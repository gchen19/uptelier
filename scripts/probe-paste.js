'use strict';

// Does a large paste arrive whole, and if not, where does it stop? (#200: on
// Windows, once, only the first 1,024 bytes of 28,411 came through.) Pastes
// again and again, and shows for each one that stops how far every stage got.
//
//   node scripts/probe-paste.js [--path=attach|direct|input] [--rounds=50]
//        [--parallel=4] [--dll=1|0] [--pastes=3] [--load=0]
//
//   attach  terminal -> hearth attach -> hearthd -> program (as in the test)
//   direct  terminal -> program: without any of ours
//   input   hearthd -> program: what the app does
//   --dll   the terminal's console: node-pty's own (1) or that of Windows (0)
//   --load  this many processes that keep the processor busy meanwhile. To make
//           it scarce without slowing the whole computer down, on two of its
//           processors: cmd /c start /b /wait /affinity 3 node scripts/probe-paste.js ...
//   --still=20  so many seconds without a byte count as stopped
//   --submit    something else: a message and its Enter, sent by the app's own code
//               (--submit=250: Enter so many ms later, whatever the length). How often does the program get both in one piece?
//               Then it can take the Enter for a part of the text.
//   --raise=ours|all  a higher priority (above normal) for hearthd, its consoles
//               and hearth attach; all: also the terminal's console and the program
//   --slow=5    a paste that took longer is shown with its longest pause
//
// A daemon of its own; other terminals are left alone.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// ---- in the program that is pasted into, and in `hearth attach` ----

// Notes every 100 ms, so that a gap says that the process itself was stuck.
if (process.env.PASTE_TRACE && !process.argv.includes('--reader')) {
  const file = process.env.PASTE_TRACE;
  delete process.env.PASTE_TRACE;
  const t = { read: 0, reads: 0, last: 0, sent: 0, input: null };
  const { ReadStream } = require('tty');
  const { emit } = ReadStream.prototype;
  ReadStream.prototype.emit = function traced(ev, d) {
    if (this.fd === 0) { t.input = this; if (ev === 'data') { t.read += d.length; t.reads++; t.last = d.length; } }
    return emit.apply(this, arguments);
  };
  const { Socket } = require('net');
  const { write } = Socket.prototype;
  Socket.prototype.write = function traced(d) {
    if (!(this instanceof require('tty').WriteStream) && Buffer.isBuffer(d)) t.sent += d.length;
    return write.apply(this, arguments);
  };
  setInterval(() => {
    const h = t.input && t.input._handle;
    try { fs.writeFileSync(file, JSON.stringify({ at: Date.now(), read: t.read, reads: t.reads, last: t.last, sent: t.sent, reading: h ? h.reading : null, paused: t.input ? t.input.isPaused() : null })); } catch (_) { /* being read */ }
  }, 100).unref();
}
function reader(file) {
  const beat = () => { try { fs.writeFileSync(`${file}.beat`, String(Date.now())); } catch (_) { /* being read */ } };
  process.stdin.setRawMode(true);
  process.stdin.on('data', (b) => {
    fs.appendFileSync(file, b);
    const s = b.toString('latin1');
    if (s.includes('201~') || s.includes('\r')) fs.appendFileSync(`${file}.end`, `${JSON.stringify({ at: Date.now(), end: s.includes('201~'), together: s.includes('201~\r'), enter: s === '\r' })}\n`);
  });
  fs.writeFileSync(file, '');
  process.stdout.write('\x1b[?2004hREADER-UP\r\n');
  setInterval(beat, 100);
}

// ---- the probe ----

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, step = 25) { for (const end = Date.now() + ms; ;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(step); } }
const size = (f) => { try { return fs.statSync(f).size; } catch (_) { return -1; } };
const text = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return ''; } };

// The consoles (conhost, OpenConsole) a process has started. Windows only.
const consolesOf = (pid) => new Promise((resolve) => {
  if (process.platform !== 'win32') { resolve([]); return; }
  require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "ParentProcessId=${Number(pid)}" | Where-Object { $_.Name -match '^(conhost|OpenConsole)' } | ForEach-Object { $_.ProcessId }`],
  { windowsHide: true, timeout: 120000 }, (e, out) => resolve(e ? [] : out.trim().split(/\s+/).filter(Boolean).map(Number)));
});

async function main() {
  const { connect } = require('../lib/hearthd/client');
  const { releasePty } = require('../lib/hearthd/daemon');
  const pty = require('node-pty');
  const PATH = arg('path', 'attach'), ROUNDS = +arg('rounds', 50), PASTES = +arg('pastes', 3), DLL = arg('dll', '1') !== '0', RAISE = arg('raise', '');
  const STILL = +arg('still', 20) * 1000, SLOW = +arg('slow', 5) * 1000;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-paste-')));
  const ns = `paste-${process.pid}`;
  const env = { ...process.env, HEARTHD_NS: ns, HEARTHD_STATE_DIR: dir, HEARTHD_NO_AUTOSTART: '1' };
  const load = Array.from({ length: +arg('load', 0) }, () => spawn(process.execPath, ['-e', 'for(;;);'], { stdio: 'ignore', windowsHide: true }));
  const daemon = spawn(process.execPath, [path.join(__dirname, '..', 'lib', 'hearthd', 'hearthd.js'), `--ns=${ns}`, `--state-dir=${dir}`, `--parent-pid=${process.pid}`], { stdio: 'ignore', windowsHide: true });
  const gone = new Promise((r) => daemon.once('exit', r));
  let c = null;
  await until(async () => (c = await connect({ ns, stateDir: dir, autostart: false }).catch(() => null)), 10000, 100);
  if (!c) throw new Error('the daemon did not start');

  const body = Array.from({ length: 400 }, (_, i) => `line ${String(i).padStart(4, '0')} ${'abcdefghij'.repeat(6)}`).join('\r');
  const paste = `\x1b[200~${body}\x1b[201~`;
  const sum = { pastes: 0, stopped: 0, wrong: 0, notReady: 0 };
  const took = [];
  let longestPause = 0;

  async function one(n) {
    const file = path.join(dir, `in-${n}`), trace = path.join(dir, `trace-${n}`);
    const program = [__filename, '--reader', file];
    let target = null, p = null, out = '', ended = false;
    if (PATH !== 'direct') ({ target } = await c.newWindow({ session: `p${n}`, cmd: process.execPath, args: program, cwd: dir }));
    if (PATH !== 'input') {
      p = pty.spawn(process.execPath, PATH === 'direct' ? program : [path.join(__dirname, '..', 'bin', 'hearth'), 'attach', target], {
        name: 'xterm-256color', cols: 120, rows: 30, cwd: dir, useConptyDll: DLL,
        env: PATH === 'direct' ? env : { ...env, PASTE_TRACE: trace, NODE_OPTIONS: `--require ${JSON.stringify(__filename.replace(/\\/g, '/'))}` },
      });
      p.onData((d) => {
        out = (out + d).slice(-20000);
        if (d.includes('\x1b[c')) p.write('\x1b[?62;22c'); // what a terminal answers
        if (d.includes('\x1b[6n')) p.write('\x1b[1;1R');
      });
      p.onExit(() => { ended = true; });
    }
    const type = (s) => (p ? p.write(s) : c.input(target, s));
    const up = await until(() => size(file) >= 0 && (!p || out.includes('READER-UP')), 60000);
    if (up && RAISE) {
      const w = target && (await c.ls()).find((x) => x.target === target);
      const pids = [daemon.pid, ...await consolesOf(daemon.pid), ...(p && PATH === 'attach' ? [p.pid] : [])];
      if (RAISE === 'all') pids.push(...await consolesOf(process.pid), ...(w ? [w.pid] : [p.pid]));
      for (const pid of pids) { try { os.setPriority(pid, os.constants.priority.PRIORITY_ABOVE_NORMAL); } catch (e) { console.log(`priority of ${pid}: ${e.message}`); } }
      if (!n) console.log(`raised: ${pids.length} processes`);
    }
    await sleep(300);
    if (!up) { sum.notReady++; console.log(JSON.stringify({ round: n, notReady: out.slice(-200) })); }
    for (let k = 0; up && k < PASTES; k++) {
      const from = size(file), t0 = Date.now();
      sum.pastes++;
      type(paste);
      let last = from, still = Date.now(), pause = 0;
      const at = []; // when each quarter was there
      while (size(file) - from < paste.length) {
        const s = size(file);
        if (s !== last) { pause = Math.max(pause, Date.now() - still); last = s; still = Date.now(); }
        while (at.length < Math.floor(4 * (s - from) / paste.length)) at.push(Date.now() - t0);
        if (Date.now() - still > STILL) break;
        await sleep(20);
      }
      await sleep(30);
      const got = text(file).slice(from);
      if (got === paste) {
        const ms = Date.now() - t0;
        took.push(ms); longestPause = Math.max(longestPause, pause);
        if (ms > SLOW) console.log(JSON.stringify({ round: n, paste: k, whole: true, ms, quartersAt: at, longestPause: pause }));
        continue;
      }
      let same = 0;
      while (same < got.length && got[same] === paste[same]) same++;
      if (got.length >= paste.length) { sum.wrong++; console.log(JSON.stringify({ round: n, paste: k, wrongAt: same, got: got.slice(same, same + 40), length: got.length })); break; }
      sum.stopped++;
      const stage = () => {
        const s = p && p._agent ? p._agent.inSocket : null;
        let t = null; try { t = JSON.parse(text(trace)); t.beatAgo = Date.now() - t.at; delete t.at; } catch (_) { /* no `hearth attach` */ }
        return { program: size(file) - from, programBeatAgo: Date.now() - +text(`${file}.beat`), ...(s && { pipeLeft: s.writableLength, pipeWritten: s.bytesWritten }), ...(t && { attach: t }), ended };
      };
      const report = { round: n, paste: k, of: paste.length, same, quartersAt: at, stopped: stage() };
      // What gets it going again?
      const tries = { 'past the terminal': () => c.input(target, 'x'), 'a key': () => type('y'), 'another size': () => p.resize(110, 28), 'and a key': () => type('z'), 'ten seconds': () => sleep(10000) };
      for (const [name, act] of Object.entries(tries)) {
        if ((name === 'past the terminal' && !target) || (name === 'another size' && !p)) continue;
        try { await act(); } catch (e) { report[name] = e.message; continue; }
        await sleep(1500);
        report[name] = stage();
      }
      console.log(JSON.stringify(report));
      break;
    }
    if (target) await c.kill(target).catch(() => {});
    if (p) { await until(() => ended, PATH === 'direct' ? 0 : 3000); if (!ended) { try { p.kill(); } catch (_) { /* gone */ } } await until(() => ended, 6000); releasePty(p); }
    for (const f of [file, `${file}.beat`, trace]) fs.rmSync(f, { force: true });
  }

  // Text without line ends, so that a CR is the Enter.
  async function submits() {
    const { HearthdBackend } = require('../lib/hearthd-backend');
    const app = new HearthdBackend({ ns, stateDir: dir, autostart: false });
    const fixed = +arg('submit', 0);
    for (const kb of [0.2, 1, 4, 8, 16, 28, 100]) {
      const r = { kb, tries: 0, together: 0, lost: 0 }, read = [], gap = [];
      await Promise.all(Array.from({ length: +arg('parallel', 4) }, async (_, i) => {
        const file = path.join(dir, `submit-${kb}-${i}`);
        const { target } = await c.newWindow({ session: `s${i}`, cmd: process.execPath, args: [__filename, '--reader', file], cwd: dir });
        await until(async () => size(file) >= 0 && (await c.ls()).some((w) => w.target === target && w.bracketedPaste), 60000);
        await sleep(300);
        for (let k = 0; k < PASTES; k++) {
          fs.rmSync(`${file}.end`, { force: true });
          const from = size(file), text1 = `\x1b[200~${'word '.repeat(kb * 205)}\x1b[201~`, at = Date.now();
          if (fixed) { await c.input(target, text1); await sleep(fixed); await c.input(target, '\r'); }
          else await app.paste(target, text1.slice(6, -6), { submit: true });
          r.tries++;
          if (!await until(() => size(file) - from >= text1.length + 1, STILL)) { r.lost++; break; }
          await sleep(50);
          const got = text(`${file}.end`).trim().split('\n').map((l) => JSON.parse(l));
          if (got.some((g) => g.together)) r.together++;
          const end = got.find((g) => g.end), enter = got.find((g) => g.enter);
          if (end) read.push(end.at - at);
          if (end && enter) gap.push(enter.at - end.at);
        }
        await c.kill(target).catch(() => {});
      }));
      const mid = (a) => a.sort((x, y) => x - y)[a.length >> 1];
      console.log(JSON.stringify({ ...r, msUntilRead: mid(read), longest: read[read.length - 1], msFromThereToEnter: mid(gap), shortest: gap[0] }));
    }
  }

  const t0 = Date.now();
  let next = 0;
  try {
    if (process.argv.some((a) => a.startsWith('--submit'))) { await submits(); return; }
    await Promise.all(Array.from({ length: +arg('parallel', 4) }, async () => { while (next < ROUNDS) await one(next++); }));
  } finally {
    for (const l of load) l.kill();
    await Promise.race([c.shutdown().catch(() => {}), sleep(3000)]); c.close();
    await Promise.race([gone, sleep(4000)]);
    if (daemon.exitCode === null) daemon.kill();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { console.log(`left: ${dir} (${e.code})`); }
  }
  took.sort((a, b) => a - b);
  console.log(JSON.stringify({ path: PATH, dll: DLL, raise: RAISE, load: load.length, ...sum, ms: { median: took[took.length >> 1], longest: took[took.length - 1], longestPause }, seconds: Math.round((Date.now() - t0) / 1000) }));
}

if (process.argv.includes('--reader')) reader(process.argv[process.argv.indexOf('--reader') + 1]);
else if (require.main === module) main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
