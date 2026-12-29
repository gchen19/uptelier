#!/usr/bin/env node
// How many terminals can this machine hold before memory runs out or the app
// gets slow? Opt-in; not part of `npm test`.
//
//   node scripts/stress-terminals.js [--engine=native|tmux] [--load=idle|history|busy]
//
// Starts its own server and engine (own namespace, temp state, own port; your
// terminals are not touched), opens terminals through the app's API in growing
// steps, and at each step measures:
//   memory   server, engine (hearthd or tmux) and the shells, separately
//   list     GET /api/windows, which every open page asks for every 3 s
//   echo     keystroke -> echo through the terminal WebSocket (p50/p95)
//   page     with Playwright: a phone-sized page with a terminal open, CPU
//            slowed 4x: frame rate, longest stall and JS heap
// It stops at the first limit reached and says which: free memory below
// --min-free-mb, echo p95 over --max-echo-ms, list over --max-list-ms, page
// stall over --max-stall-ms, or a terminal that could not be created.
//
//   --load=idle      shells at a prompt
//   --load=history   every terminal printed 10,000 lines, so its history is full
//   --load=busy      every terminal prints 10 lines a second, like working agents
//   --steps=10,25,50,100,...   terminals at each step
//   --min-free-mb=2500  --max-echo-ms=500  --max-list-ms=2000  --max-stall-ms=1000
//   --port=7899  --no-page  --keep-going (report slowness, stop only on memory or failure)
//   --json=FILE  append one JSON line per step

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
const WebSocket = require('ws');
const { endTmux } = require('./lib/end-tmux');

const opt = (k, d) => {
  const a = process.argv.find((x) => x === `--${k}` || x.startsWith(`--${k}=`));
  return !a ? d : a.includes('=') ? a.slice(a.indexOf('=') + 1) : true;
};
const WIN = process.platform === 'win32';
const REPO = path.join(__dirname, '..');
const ENGINE = opt('engine', WIN ? 'native' : 'tmux');
const LOAD = opt('load', 'idle');
const PORT = Number(opt('port', 7899));
const STEPS = String(opt('steps', '10,25,50,100,200,300,400,600,800,1000')).split(',').map(Number);
const LIM = { free: Number(opt('min-free-mb', 2500)), echo: Number(opt('max-echo-ms', 500)), list: Number(opt('max-list-ms', 2000)), stall: Number(opt('max-stall-ms', 1000)) };
const S = 'claude-hub';
const BASE = `http://127.0.0.1:${PORT}`;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-stress-'));
const NS = `stress${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : NaN; };
const MB = 1048576;

const env = {
  ...process.env, HEARTHBAY_ENGINE: ENGINE, HEARTHBAY_PORT: String(PORT), HEARTHBAY_HOST: '127.0.0.1', HEARTHBAY_TMUX_MIRROR: '0',
  HEARTHBAY_HEARTHD_NS: NS, HEARTHD_STATE_DIR: path.join(DIR, 'h'), TMUX_TMPDIR: DIR, UPLOAD_DIR: path.join(DIR, 'u'),
  HEARTHBAY_AGENT_SESSIONS_DIR: path.join(DIR, 'a'), HEARTHBAY_SESSION_CWD: DIR, HEARTHBAY_ADMIN: '0', PUSH_ENABLED: '0', HEARTHBAY_USAGE: '0', HEARTHBAY_TERM: 'native',
};
for (const k of ['TMUX', 'TMUX_PANE', 'HEARTH_WINDOW']) delete env[k];

// Lines typed into each terminal.
const LINE = 'compiling module and checking every file it needs before the next step of the build';
const LOADS = WIN ? {
  history: `1..10000 | % { "$_ ${LINE}" }`,
  busy: `$i=0; while ($true) { $i++; "$i ${LINE}"; Start-Sleep -Milliseconds 100 }`,
} : {
  history: `i=0; while [ $i -lt 10000 ]; do i=$((i+1)); echo "$i ${LINE}"; done`,
  // No sleep process per line: this measures terminals, not fork().
  busy: `mkfifo p$$; exec 9<>p$$; rm p$$; i=0; while :; do i=$((i+1)); echo "$i ${LINE}"; read -t 0.1 -u 9; done`,
};

// ---- processes ---------------------------------------------------------------

// pid -> { ppid, mem } for every process. Linux: proportional memory, so pages
// shared by a hundred shells are counted once.
function processes() {
  const out = new Map();
  if (WIN) {
    const j = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,PrivatePageCount | ConvertTo-Json -Compress'], { encoding: 'utf8', maxBuffer: 64 * MB }));
    for (const p of j) out.set(p.ProcessId, { ppid: p.ParentProcessId, mem: Number(p.PrivatePageCount) });
    return out;
  }
  for (const l of execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8', maxBuffer: 64 * MB }).split('\n')) {
    const [pid, ppid, rss] = l.trim().split(/\s+/).map(Number);
    if (pid) out.set(pid, { ppid, mem: rss * 1024 });
  }
  return out;
}
function memOf(pids, all) {
  let sum = 0;
  for (const pid of pids) {
    let m = all.get(pid) ? all.get(pid).mem : 0;
    try { m = Number(/^Pss:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))[1]) * 1024; } catch (_) { /* not Linux */ }
    sum += m;
  }
  return sum / MB;
}
function descendants(root, all) {
  const kids = new Map();
  for (const [pid, p] of all) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(pid); }
  const out = []; const todo = [root];
  while (todo.length) for (const k of kids.get(todo.pop()) || []) { out.push(k); todo.push(k); }
  return out;
}
const hearth = (...a) => spawnSync(process.execPath, [path.join(REPO, 'bin', 'hearth'), `--ns=${NS}`, `--state-dir=${env.HEARTHD_STATE_DIR}`, ...a], { env, encoding: 'utf8', timeout: 30000 });
function enginePid() {
  if (ENGINE === 'tmux') return Number(execFileSync('tmux', ['display-message', '-p', '#{pid}'], { env, encoding: 'utf8' }));
  return Number(/"?pid"?\D+(\d+)/.exec(hearth('stats').stdout)[1]);
}
function freeMb() {
  try { return Number(/^MemAvailable:\s+(\d+)/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'))[1]) / 1024; } catch (_) { return os.freemem() / MB; }
}
const cpuNow = () => os.cpus().reduce((a, c) => { const t = Object.values(c.times).reduce((x, y) => x + y, 0); return { idle: a.idle + c.times.idle, all: a.all + t }; }, { idle: 0, all: 0 });

// ---- probes --------------------------------------------------------------------

const api = async (m, p, body) => {
  const r = await fetch(BASE + p, { method: m, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${m} ${p}: ${r.status} ${j.error || ''}`);
  return j;
};
async function listMs(n = 5) {
  const t = [];
  for (let i = 0; i < n; i++) { const a = performance.now(); await api('GET', '/api/windows'); t.push(performance.now() - a); }
  return pct(t, 0.5);
}
class Probe {
  constructor(index) { this.index = index; this.out = ''; }
  open() {
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/term/${S}/${this.index}?cols=80&rows=24`);
    this.ws.on('message', (d) => { this.out = (this.out + d).slice(-4000); if (this.wait && this.out.includes(this.wait.s)) { const w = this.wait; this.wait = null; w.r(performance.now()); } });
    return new Promise((r, j) => { this.ws.on('open', r); this.ws.on('error', j); });
  }
  async echo(n = 30) {
    const t = [];
    for (let i = 0; i < n; i++) {
      this.out = '';
      const mark = String.fromCharCode(97 + (i % 26));
      const got = new Promise((r) => { this.wait = { s: mark, r }; });
      const a = performance.now();
      this.ws.send(Buffer.from(mark));
      t.push((await Promise.race([got, sleep(5000).then(() => a + 5000)])) - a);
      await sleep(40);
    }
    this.ws.send(Buffer.from('\x15'));
    return { p50: pct(t, 0.5), p95: pct(t, 0.95) };
  }
}
async function openPage(index) {
  const { chromium, devices } = require('playwright');
  const browser = await chromium.launch();
  const { deviceScaleFactor, ...phone } = devices['Pixel 7'];
  const ctx = await browser.newContext({ ...phone, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.goto(`${BASE}/?s=${S}&i=${index}`);
  await page.waitForTimeout(3000);
  return {
    // Seven seconds: at least two refreshes of the terminal list.
    async measure() {
      const r = await page.evaluate(() => new Promise((done) => {
        let n = 0; let worst = 0; let last = performance.now(); const t0 = last;
        const f = (t) => { n++; worst = Math.max(worst, t - last); last = t; if (t - t0 > 7000) done({ fps: n / ((t - t0) / 1000), stall: worst }); else requestAnimationFrame(f); };
        requestAnimationFrame(f);
      }));
      const { metrics } = await cdp.send('Performance.getMetrics');
      const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
      return { ...r, heap: m.JSHeapUsedSize / MB, nodes: m.Nodes };
    },
    close: () => browser.close(),
  };
}

// ---- run -------------------------------------------------------------------------

async function main() {
  const log = fs.openSync(path.join(DIR, 'server.log'), 'a');
  const server = spawn(process.execPath, [path.join(REPO, 'server.js')], { env, stdio: ['ignore', log, log], cwd: REPO });
  let page = null; let stop = '';
  const probe = new Probe(0);
  const bye = async () => {
    if (page) await page.close().catch(() => {});
    try { probe.ws.terminate(); } catch (_) { /* never opened */ }
    if (ENGINE === 'tmux') endTmux(env); else hearth('shutdown');
    server.kill();
    await sleep(500);
    await fs.promises.rm(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch((e) => console.error(`left behind: ${DIR} (${e.code})`));
  };
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => bye().then(() => process.exit(130)));
  try {
    for (let i = 0; ; i++) {
      const up = await new Promise((r) => { const c = net.connect(PORT, '127.0.0.1', () => { c.destroy(); r(true); }).on('error', () => r(false)); });
      if (up) break;
      if (i > 100 || server.exitCode !== null) throw new Error(`server did not start: ${fs.readFileSync(path.join(DIR, 'server.log'), 'utf8').slice(-600)}`);
      await sleep(100);
    }
    console.log(`${os.type()} ${os.arch()}, ${os.cpus().length} cores, ${Math.round(os.totalmem() / MB)} MB, ${Math.round(freeMb())} MB free; engine ${ENGINE}, load ${LOAD}`);
    console.log('   n |  server  engine  shells MB | per term | free MB | cpu% | list ms | echo p50/p95 ms | page fps  stall ms  heap MB');
    let n = 0;
    await api('POST', `/api/session/${S}`, { name: 'probe', shell: true }); n++;
    await sleep(1500);
    await probe.open();
    await sleep(500);
    if (!opt('no-page', false)) page = await openPage(0);
    let base = null; let last = 0;
    const filled = async (i) => {
      for (let k = 0; k < 150; k++) {
        if (/^10000 /m.test(await (await fetch(`${BASE}/api/capture/${S}/${i}`)).text())) return;
        await sleep(200);
      }
    };
    for (const target of [1, ...STEPS]) {
      const t0 = performance.now(); const from = n;
      while (n < target) {
        if (freeMb() < LIM.free) { stop = `free memory under ${LIM.free} MB`; break; }
        let w;
        try { w = await api('POST', `/api/session/${S}`, { name: `t${n}`, shell: true }); } catch (e) { stop = `could not create terminal ${n + 1}: ${e.message}`; break; }
        if (LOADS[LOAD]) await api('POST', `/api/paste/${S}/${w.index}`, { text: LOADS[LOAD], submit: true });
        last = w.index;
        n++;
        // One after the other, or what they still take is not in the check above.
        if (LOAD === 'history') await filled(last);
      }
      const made = n > from ? (performance.now() - t0) / (n - from) : 0;
      await sleep(2500);
      const c0 = cpuNow();
      const list = await listMs();
      const echo = await probe.echo();
      const pg = page ? await page.measure() : null;
      const c1 = cpuNow();
      const all = processes(); const ep = enginePid();
      const r = {
        engine: ENGINE, load: LOAD, n, server: memOf([server.pid], all), engineMb: memOf([ep], all), shells: memOf(descendants(ep, all), all),
        free: freeMb(), cpu: 100 * (1 - (c1.idle - c0.idle) / (c1.all - c0.all)), list, echo50: echo.p50, echo95: echo.p95, createMs: made, ...(pg || {}),
      };
      const total = r.server + r.engineMb + r.shells;
      if (!base) base = { n, total };
      r.perTerm = n > base.n ? (total - base.total) / (n - base.n) : 0;
      const f = (v, w, d = 0) => (Number.isFinite(v) ? v.toFixed(d) : '-').padStart(w);
      console.log(`${f(n, 4)} | ${f(r.server, 7)} ${f(r.engineMb, 7)} ${f(r.shells, 7)}    | ${f(r.perTerm, 8, 2)} | ${f(r.free, 7)} | ${f(r.cpu, 4)} | ${f(list, 7)} | ${f(echo.p50, 6, 1)} / ${f(echo.p95, 6, 1)} | ${f(r.fps, 8)} ${f(r.stall, 9)} ${f(r.heap, 8, 1)}`);
      if (opt('json', '')) fs.appendFileSync(opt('json', ''), `${JSON.stringify(r)}\n`);
      if (server.exitCode !== null) stop = 'the server died';
      const slow = [echo.p95 > LIM.echo && `echo p95 over ${LIM.echo} ms`, list > LIM.list && `list over ${LIM.list} ms`, pg && pg.stall > LIM.stall && `page stalls over ${LIM.stall} ms`].filter(Boolean);
      if (slow.length && !stop) { if (opt('keep-going', false)) console.log(`       slow: ${slow.join(', ')}`); else stop = slow.join(', '); }
      if (stop) break;
    }
    console.log(stop ? `stopped at ${n} terminals: ${stop}` : `no limit reached at ${n} terminals`);
  } finally { await bye(); }
}

main().catch((e) => { console.error(`stress: ${e.stack}`); process.exit(1); });
