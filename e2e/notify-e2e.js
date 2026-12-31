#!/usr/bin/env node
// Which notifications really go out. The real server, with a stand-in for
// Claude at work in its terminals and a push service of its own that decrypts
// what three devices get, each with another level (lib/notifier.js). Then the
// phone's half in a browser: the service worker, the settings, the banner.
//
//   node e2e/notify-e2e.js [--engine=native|tmux] [--part=NAME] [--shots=DIR]
//
// Its parts (requests, finished, commands, rest, browser) run side by side, each
// with a server of its own. One of them alone: --part, and --log for its server's
// output.
//
// --server=DIR runs another checkout's server through the same events and only
// prints what each device got: the same afternoon, before and after a change.

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const ece = require('http_ece'); // web-push's own
const { WebSocket } = require('ws');
const { endTmux } = require('../scripts/lib/end-tmux');

const ROOT = path.resolve(__dirname, '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v === undefined ? true : v]; }));
if (process.platform === 'win32') { console.log('skipped: no way here to give a stand-in its name'); process.exit(0); }
const ENGINE = args.engine || 'native';
const SERVER = path.resolve(args.server || ROOT);
const COMPARE = !!args.server;
const S = 'claude-hub';
const PARTS = ['requests', 'finished', 'commands', 'rest', ...(COMPARE ? [] : ['browser'])];
if (!args.part) {
  const runs = PARTS.map((part) => new Promise((done) => {
    const c = spawn(process.execPath, [__filename, ...process.argv.slice(2), `--part=${part}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    for (const x of [c.stdout, c.stderr]) x.on('data', (d) => { out += d; });
    c.on('close', (code) => done({ part, out, code }));
  }));
  (async () => {
    let bad = 0;
    const sent = {};
    for (const r of runs) {
      const { part, out, code } = await r;
      if (code) bad++;
      for (const m of out.matchAll(/^sent (\w+) (\d+)$/gm)) sent[m[1]] = (sent[m[1]] || 0) + +m[2];
      console.log(`== ${part}\n${out.replace(/^sent .*\n/gm, '')}`);
    }
    console.log(`Sent in all: ${Object.entries(sent).map(([d, c]) => `${d} ${c}`).join(', ')}`);
    console.log(bad ? `${bad} part(s) failed` : 'All parts passed');
    process.exit(bad ? 1 : 0);
  })();
  return;
}
const HOLD = 2000, REMIND = 3000, SETTLE = 1000;
const DIR = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-ne-')));
const NS = `ne-${process.pid}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000) { const end = Date.now() + ms; for (;;) { let v; try { v = await fn(); } catch (_) { v = null; } if (v || Date.now() > end) return v; await sleep(50); } }
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => r(n)); }); });

const env = {
  ...process.env, UPTELIER_ENGINE: ENGINE, UPTELIER_HOST: '127.0.0.1', UPTELIER_UPTELD_NS: NS, UPTELIER_TMUX_MIRROR: '0',
  UPTELD_STATE_DIR: path.join(DIR, 'state'), TMUX_TMPDIR: DIR, UPLOAD_DIR: path.join(DIR, 'up'), UPTELIER_USAGE: '0', UPTELIER_ADMIN: '0',
  UPTELIER_AGENT_SESSIONS_DIR: path.join(DIR, 'rec'), UPTELIER_SESSION_CWD: DIR, CLAUDE_CONFIG_DIR: path.join(DIR, 'claude'), HOME: DIR,
  UPTELD_SPAWN: 'detached', SHELL: '/bin/sh', PS1: '$ ', TMUX_SESSIONS: S,
  UPTELIER_ALLOWED_HOSTS: '', UPTELIER_PUBLIC_URL: '', UPTELIER_REQUIRE_TS_USER: '',
  PUSH_ENABLED: '1', UPTELIER_STATUS_POLL_MS: '200', UPTELIER_NOTIFY_HOLD_MS: String(HOLD), UPTELIER_NOTIFY_REMIND_MS: String(REMIND), UPTELIER_NOTIFY_SETTLE_MS: String(SETTLE),
  NODE_EXTRA_CA_CERTS: path.join(DIR, 'cert.pem'), STANDIN_DIR: path.join(DIR, 'ctl'),
};
for (const k of ['TMUX', 'TMUX_PANE', 'UPTEL_WINDOW', 'UPTELD_NS']) delete env[k];

// Claude Code as far as the server can tell: its process name, its note of what
// it is doing, its transcript, its screen. Does what <ctl>/<name>.json says.
const STANDIN = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const name = process.argv[2], conf = process.env.CLAUDE_CONFIG_DIR, id = crypto.randomUUID(), cwd = process.cwd();
const file = path.join(conf, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), id + '.jsonl');
const note = path.join(conf, 'sessions', process.pid + '.json');
for (const f of [file, note]) fs.mkdirSync(path.dirname(f), { recursive: true });
const say = (type, message) => fs.appendFileSync(file, JSON.stringify({ type, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd, sessionId: id, message }) + '\\n');
const status = (s) => { fs.writeFileSync(note + '.x', JSON.stringify({ pid: process.pid, sessionId: id, cwd, kind: 'interactive', status: s, name, nameSource: 'user', updatedAt: Date.now(), promptedAt: Date.now() })); fs.renameSync(note + '.x', note); };
let last = '';
status('idle');
setInterval(() => {
  let raw; try { raw = fs.readFileSync(path.join(process.env.STANDIN_DIR, name + '.json'), 'utf8'); } catch (_) { return; }
  if (raw === last) return;
  last = raw;
  const c = JSON.parse(raw);
  if (c.prompt) say('user', { role: 'user', content: c.prompt });
  if (c.reply) say('assistant', { id: 'm' + Date.now(), role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: c.reply }] });
  process.stdout.write('\\x1b[2J\\x1b[H' + c.screen.join('\\r\\n') + (c.bell ? '\\x07' : ''));
  status(c.status);
  fs.writeFileSync(path.join(process.env.STANDIN_DIR, name + '.did'), String(c.n));
}, 40);
`;
const LINE = '─'.repeat(44);
const SCREEN = {
  work: ['⏺ Reading files', '', '✻ Wiring the parser… (12s · esc to interrupt)', '', LINE, '❯ ', LINE],
  quiet: ['⏺ That is it.', '', LINE, '❯ ', LINE, '  ? for shortcuts'],
  fetch: ['⏺ Fetch(https://example.com/toolchain.tar.gz)', '', LINE, ' Fetch', '', '   https://example.com/toolchain.tar.gz', '', ' Do you want to allow Claude to fetch this content?', ' ❯ 1. Yes', "   2. Yes, and don't ask again for example.com", '   3. No, and tell Claude what to do differently (esc)', ''],
  curl: ['⏺ Bash(curl -LO https://example.com/kit.tar.gz)', '', LINE, ' Bash command', ' Download the kit', '', '╌'.repeat(44), ' curl -LO https://example.com/kit.tar.gz', '╌'.repeat(44), '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' tab to amend · esc to cancel'],
  bash: ['⏺ Bash(sudo apt install verilator)', '', LINE, ' Bash command', '', '   sudo apt install verilator', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No, and tell Claude what to do differently (esc)', ''],
};

// ---- the push service ------------------------------------------------------
const devices = {};
const got = []; // { at, dev, ttl, urgency, topic, ...payload }
async function pushService() {
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', path.join(DIR, 'key.pem'), '-out', path.join(DIR, 'cert.pem')], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`openssl: ${r.error || r.stderr}`);
  const srv = https.createServer({ key: fs.readFileSync(path.join(DIR, 'key.pem')), cert: fs.readFileSync(path.join(DIR, 'cert.pem')) }, (q, res) => {
    const chunks = [];
    q.on('data', (c) => chunks.push(c));
    q.on('end', () => {
      const d = devices[q.url.slice(1)];
      if (!d) { res.statusCode = 410; return res.end(); }
      const text = ece.decrypt(Buffer.concat(chunks), { version: 'aes128gcm', privateKey: d.ecdh, authSecret: d.auth.toString('base64url') });
      got.push({ at: Date.now(), dev: q.url.slice(1), ttl: +q.headers.ttl, urgency: q.headers.urgency, topic: q.headers.topic, ...JSON.parse(text) });
      res.statusCode = 201; res.end();
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return srv;
}
function device(name, port) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const d = devices[name] = { ecdh, auth: crypto.randomBytes(16), endpoint: `https://127.0.0.1:${port}/${name}` };
  d.sub = { endpoint: d.endpoint, keys: { p256dh: ecdh.getPublicKey('base64url'), auth: d.auth.toString('base64url') } };
  return d;
}

// ---- the server ------------------------------------------------------------
let server = null, base = '';
const api = (url, body, method = 'POST') => fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }).then((r) => r.json());
async function startServer() {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(SERVER, 'server.js')], { cwd: SERVER, env: { ...env, UPTELIER_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.log = '';
  for (const s of [server.stdout, server.stderr]) s.on('data', (d) => { server.log += d; });
  if (!await until(() => /Uptelier running/.test(server.log), 20000)) throw new Error(`no server:\n${server.log}`);
}
async function stopServer() {
  server.kill('SIGTERM');
  if (!await until(() => server.exitCode !== null || server.signalCode, 6000)) throw new Error('the server does not stop');
}

const wins = {};
let n = 0;
async function win(name) {
  if (wins[name]) return wins[name];
  const { index } = await api(`/api/session/${S}`, { tool: 'shell', cwd: DIR });
  const w = wins[name] = { name, index, key: `${S}:${index}` };
  const ctl = (what) => path.join(DIR, 'ctl', `${name}.${what}`);
  w.does = async (c) => {
    fs.writeFileSync(ctl('x'), JSON.stringify({ ...c, n: ++n }));
    fs.renameSync(ctl('x'), ctl('json'));
    const mine = String(n);
    if (!await until(() => fs.readFileSync(ctl('did'), 'utf8') === mine)) throw new Error(`the stand-in ${name} does not follow`);
    await sleep(700); // (seen by a pass or two of the server)
  };
  w.works = () => w.does({ screen: SCREEN.work, status: 'busy', prompt: 'Go on' });
  w.ends = (reply = 'All 42 tests pass.', status = 'idle', more = {}) => w.does({ screen: SCREEN.quiet, status, reply, ...more });
  w.asks = (what) => w.does({ screen: SCREEN[what], status: 'waiting' });
  w.state = async () => (await (await fetch(`${base}/api/windows`)).json()).find((x) => x.index === index);
  await until(async () => (await (await fetch(`${base}/api/capture/${S}/${index}`)).text()).trim());
  await api(`/api/paste/${S}/${index}`, { text: `'${path.join(DIR, 'bin', 'claude')}' '${name}'`, submit: true });
  await w.works();
  if (!await until(async () => (await w.state()).status === 'working')) throw new Error(`${name} is not seen: ${JSON.stringify(await w.state())}`);
  return w;
}
// A page that has the terminal open.
async function open(w) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/term/${S}/${w.index}?cols=80&rows=24&ctl=1`);
  await new Promise((ok, no) => { ws.on('open', ok); ws.on('error', no); });
  await sleep(600);
  return { close: () => new Promise((ok) => { ws.on('close', ok); ws.close(); }) };
}

// ---- the examples ----------------------------------------------------------
const results = [];
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || 'not equal'}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
const ok = (v, m) => { if (!v) throw new Error(m || 'expected something truthy'); };
const LEVELS = { phone: 'finished', tablet: 'needs', desk: 'all' };
const totals = {};
// what(): who got what since `from`: { phone: ['title | body', ...], ... }
const since = (from) => Object.fromEntries(Object.keys(LEVELS).map((d) => [d, got.slice(from).filter((g) => g.dev === d && g.data.kind !== 'settled')]));
const words = (list) => list.map((g) => `${g.title} | ${g.body}`);

async function example(name, fn) {
  const from = got.length;
  const news = () => since(from);
  let bad = null;
  try { await fn(news); } catch (e) { bad = e; }
  // Whatever is still held or due belongs to this one.
  await sleep(COMPARE ? 300 : 200);
  const g = news();
  if (!bad || COMPARE) console.log(`${COMPARE ? '----' : 'PASS'} ${name}`); else console.log(`FAIL ${name}\n     ${String(bad.stack || bad).split('\n').slice(0, 5).join('\n     ')}`);
  for (const d of Object.keys(LEVELS)) {
    totals[d] = (totals[d] || 0) + g[d].length;
    console.log(`       ${`${d} (${COMPARE ? 'no levels' : LEVELS[d]})`.padEnd(18)} ${g[d].length ? words(g[d]).join('\n'.padEnd(27)) : '–'}`);
  }
  results.push(COMPARE || !bad);
}
const held = () => sleep(HOLD + 800);

async function examples(part) {
  const api1 = await win('api server'), docs = await win('docs'), fw = await win('firmware');
  const all3 = (g, want) => { for (const d of Object.keys(want)) eq(words(g[d]), want[d], d); };

  if (part === 'requests') {
  await example('a request to download something arrives at once, as urgent', async (news) => {
    await fw.asks('fetch');
    const g = news();
    const body = 'firmware | Needs permission · Fetch: https://example.com/toolchain.tar.gz';
    all3(g, { phone: [body], tablet: [body], desk: [body] });
    const [p] = g.phone;
    eq([p.urgency, p.ttl, p.renotify, p.data.tier], ['high', 3600, true, 'high']);
    ok(p.tag.startsWith('ask-') && p.replaces.some((t) => t.startsWith('win-')), 'a notification of its own, that takes an unread "Done" away');
  });

  await example('unanswered, it is repeated: once', async (news) => {
    await sleep(REMIND);
    await sleep(REMIND + 500);
    const again = 'firmware | Still waiting · Needs permission · Fetch: https://example.com/toolchain.tar.gz';
    all3(news(), { phone: [again], tablet: [again], desk: [again] });
    eq(news().phone[0].topic, got.find((x) => x.dev === 'phone').topic, 'takes the place of the first where that is undelivered');
  });

  await example('a request to run a command, answered in time, is not repeated', async (news) => {
    await fw.works();
    await fw.asks('bash');
    await fw.works();
    await sleep(REMIND + 500);
    eq(news().phone.length, 1);
    ok(/Needs permission/.test(news().phone[0].body));
  });

  await example('two commands to allow, one right after the other: both are told', async (news) => {
    await docs.asks('bash');
    await docs.asks('curl');
    await docs.works();
    eq(words(news().phone), ['docs | Needs permission · Bash command: sudo apt install verilator', 'docs | Needs permission · Bash command: curl -LO https://example.com/kit.tar.gz']);
  });

  await example('a question that came while it was open, and was left', async (news) => {
    const page = await open(fw);
    await fw.works();
    await fw.asks('bash');
    eq(news().phone.length, 0, 'on show');
    await page.close();
    await sleep(REMIND + 700);
    ok(news().phone.length === 1 && /^Still waiting · Needs permission/.test(news().phone[0].body), JSON.stringify(words(news().phone)));
    await fw.works();
  });

  await example('answered on another computer: the number on the closed phone goes down', async (news) => {
    for (const w of [fw, docs]) await w.works();
    const bad = await fetch(`${base}/api/push/badge`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: devices.phone.endpoint, count: -1 }) });
    eq(bad.status, 400);
    eq(await api('/api/push/badge', { endpoint: devices.phone.endpoint, count: 0 }), { ok: true });
    const quiet = () => got.filter((g) => g.data.kind === 'settled');
    const before = quiet().length;
    await fw.asks('bash');
    await docs.asks('curl');
    eq(news().phone.map((g) => g.needs.count), [1, 2]);
    // Looked at on the computer, and not answered. (Nor repeated: that brings the number too.)
    const pages = [await open(fw), await open(docs)];
    await sleep(SETTLE + 500);
    eq(quiet().length, before);
    await fw.works();
    await sleep(SETTLE + 700);
    eq(quiet().slice(before).map((g) => [g.dev, g.title, g.silent, g.needs]), [['phone', '1 terminal needs you', true, { count: 1, over: [fw.key] }]], 'only where a number is known');
    await docs.works();
    await sleep(SETTLE + 700);
    eq(quiet().slice(before + 1).map((g) => [g.dev, g.title, g.needs.count]), [['phone', 'Nothing needs you now', 0]]);
    for (const p of pages) await p.close();
  });
  }
  if (part === 'finished') {
  await example('finished, and Claude goes on by itself: nothing', async (news) => {
    await api1.ends('The build is running.');
    await sleep(500);
    await api1.works();
    await held();
    all3(news(), { phone: [], tablet: [], desk: [] });
  });

  await example('finished: one "Done", a little later', async (news) => {
    await api1.ends('All 42 tests pass.');
    if (!COMPARE) eq(news().phone.length, 0, 'held');
    await held();
    const done = 'api server | Done · All 42 tests pass.';
    all3(news(), { phone: [done], tablet: [], desk: [done] });
    eq([news().phone[0].urgency, news().phone[0].data.index], ['normal', api1.index]);
  });

  await example('three finish within the same moments: one notification', async (news) => {
    for (const w of [api1, docs, fw]) await w.works();
    for (const w of [api1, docs, fw]) await w.ends();
    await held();
    const g = news();
    eq([g.phone.length, g.tablet.length, g.desk.length], [1, 0, 1]);
    eq([g.phone[0].title, g.phone[0].body, g.phone[0].data.list], ['3 terminals finished', 'api server, docs, firmware', true]);
  });

  await example('an update stops the server: what was held is told first', async (news) => {
    await docs.works();
    await docs.ends('Deployed.');
    eq(COMPARE ? 0 : news().phone.length, 0);
    await stopServer();
    all3(news(), { phone: ['docs | Done · Deployed.'], tablet: [], desk: ['docs | Done · Deployed.'] });
    await startServer();
    await sleep(1500);
    eq(news().phone.length, 1, 'and not again by the next one');
  });
  }
  if (part === 'commands') {
  await example('a turn ends, a background command still runs', async (news) => {
    await docs.works();
    await docs.ends('CI is running; I will look at it when it is through.', 'shell');
    await held();
    all3(news(), { phone: [], tablet: [], desk: ['docs | Turn ended · a command is still running · CI is running; I will look at it when it is through.'] });
  });

  await example('that command ends and Claude goes on, then finishes', async (news) => {
    await docs.ends('CI is running; I will look at it when it is through.', 'idle');
    await docs.works();
    await docs.ends('CI is green.');
    await held();
    const done = 'docs | Done · CI is green.';
    all3(news(), { phone: [done], tablet: [], desk: [done] });
  });

  await example('a background command ends and Claude does not go on: now it is done', async (news) => {
    await docs.works();
    await docs.ends('The soak test runs.', 'shell');
    await held();
    await docs.does({ screen: SCREEN.quiet, status: 'idle' });
    await held();
    all3(news(), { phone: ['docs | Done · The soak test runs.'], tablet: [], desk: ['docs | Turn ended · a command is still running · The soak test runs.'] });
  });

  await example('a muted terminal: quiet when it finishes, heard when it asks', async (news) => {
    await api('/api/push/mutes', { endpoint: devices.phone.endpoint, mutedWindows: [fw.key] }, 'PATCH');
    await fw.ends();
    await held();
    eq([news().phone.length, news().desk.length], [0, 1]);
    await fw.works();
    await fw.asks('bash');
    eq(news().phone.length, 1);
    await fw.works();
    await api('/api/push/mutes', { endpoint: devices.phone.endpoint, muteAll: true }, 'PATCH');
    await fw.asks('fetch');
    eq(news().phone.length, 1, 'silent, where the device wants that');
    await fw.works();
    await api('/api/push/mutes', { endpoint: devices.phone.endpoint, muteAll: false, mutedWindows: [] }, 'PATCH');
  });
  }
  if (part === 'rest') {
  await example('a reply that ends in a question counts as a request', async (news) => {
    await api1.works();
    await api1.ends('The branch is ready and its tests pass.\n\nWant me to open a pull request? Merging it deploys.');
    const q = 'api server | Asks you · Want me to open a pull request?';
    all3(news(), { phone: [q], tablet: [q], desk: [q] });
    eq(news().phone[0].urgency, 'high');
    await held();
    eq(news().phone.length, 1, 'and is not told again as "Done"');
  });

  await example('opened before it is told: nothing', async (news) => {
    await api1.works();
    await api1.ends();
    const page = await open(api1);
    await held();
    await page.close();
    all3(news(), { phone: [], tablet: [], desk: [] });
  });

  if (ENGINE === 'tmux') {
    await example('tmux does not answer for a moment: what was held is still told', async (news) => {
      await api1.works();
      await api1.ends('Built.');
      fs.writeFileSync(path.join(DIR, 'ctl', 'deaf'), '');
      await sleep(350);
      fs.unlinkSync(path.join(DIR, 'ctl', 'deaf'));
      await held();
      eq(words(news().phone), ['api server | Done · Built.']);
      ok(COMPARE || fs.existsSync(path.join(DIR, 'ctl', 'was-deaf')), 'it was asked, and did not answer');
    });
  }

  await example('a Stop hook that rings the bell adds nothing', async (news) => {
    await api1.works();
    await api1.ends('Tidied up.', 'idle', { bell: true });
    await held();
    await sleep(3500); // (past a bell's grace)
    eq(news().phone.length, 1);
  });

  }
}

// ---- the phone's half --------------------------------------------------------
async function browserChecks() {
  const { chromium } = require('playwright');
  // (The whole browser: the headless shell refuses notifications.)
  const browser = await chromium.launch({ channel: 'chromium' });
  const check = async (name, fn) => {
    try { await fn(); results.push(true); console.log(`PASS ${name}`); } catch (e) {
      results.push(false); console.log(`FAIL ${name}\n     ${String(e.stack || e).split('\n').slice(0, 6).join('\n     ')}`);
    }
  };
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true });
    await ctx.grantPermissions(['notifications'], { origin: base });
    const d = devices.browser;
    await ctx.addInitScript((sub) => {
      if (window !== top) return;
      // Playwright's Chromium has no push service: this is the one above.
      let on = true;
      const it = { endpoint: sub.endpoint, toJSON: () => sub, unsubscribe: async () => { on = false; return true; } };
      PushManager.prototype.getSubscription = async () => (on ? it : null);
      PushManager.prototype.subscribe = async () => { on = true; return it; };
      localStorage.setItem('uptelier:open-last', '0');
      navigator.setAppBadge = async (c) => { window.iconNumber = c; };
      navigator.clearAppBadge = async () => { window.iconNumber = 0; };
    }, d.sub);
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base);
    await page.waitForFunction(() => deviceLevel).catch(async (e) => { throw new Error(`no level: ${JSON.stringify(await page.evaluate(async () => [pushBlocked(), Notification.permission, serverPush, deviceEndpoint, !!(await navigator.serviceWorker.getRegistration())]))} ${errors}`); });
    const stored = async () => { const r = await fetch(`${base}/api/push/mutes?endpoint=${encodeURIComponent(d.endpoint)}`); return r.json(); };

    await check('settings: the level is shown, kept by the server, and there after a reload', async () => {
      await page.evaluate(() => openAppearanceDrawer());
      await page.waitForSelector('#push-choices:not([hidden])');
      const pressed = () => page.getAttribute('#push-level [aria-pressed="true"]', 'data-level');
      eq(await pressed(), 'finished', 'what a device starts with');
      if (args.shots) { await page.locator('#push-choices').scrollIntoViewIfNeeded(); await sleep(400); await page.screenshot({ path: path.join(args.shots, 'settings.png') }); }
      await page.click('#push-level [data-level="needs"]');
      ok(await until(async () => (await stored()).level === 'needs'), JSON.stringify(await stored()));
      ok(/Only when an agent needs you/.test(await page.textContent('#push-level-hint')));
      await page.click('#push-muted-ask');
      ok(await until(async () => (await stored()).muteAll === true), 'muted means silent');
      await page.reload();
      await page.waitForFunction(() => deviceLevel === 'needs' && deviceMuteAll === true);
      await page.evaluate(() => openAppearanceDrawer());
      await page.waitForSelector('#push-choices:not([hidden])');
      eq([await pressed(), await page.isChecked('#push-muted-ask')], ['needs', false]);
      await page.click('#push-muted-ask');
      ok(await until(async () => (await stored()).muteAll === false));
    });

    await check('settings: a choice the server does not take is taken back, and said', async () => {
      await page.route('**/api/push/mutes', (r) => r.fulfill({ status: 500, json: {} }));
      await page.click('#push-level [data-level="all"]');
      await page.waitForFunction(() => /Couldn't save/.test(document.getElementById('toast-container').textContent));
      eq(await page.getAttribute('#push-level [aria-pressed="true"]', 'data-level'), 'needs');
      await page.unroute('**/api/push/mutes');
      eq((await stored()).level, 'needs');
    });

    await check('settings: two quick changes, and a slow server: the last one counts', async () => {
      let first = true;
      await page.route('**/api/push/mutes', async (r) => { if (r.request().method() === 'PATCH' && first) { first = false; await sleep(400); } await r.continue(); });
      await page.click('#push-level [data-level="finished"]');
      await page.click('#push-level [data-level="all"]');
      await page.waitForFunction(() => !levelSaving);
      eq([await page.getAttribute('#push-level [aria-pressed="true"]', 'data-level'), (await stored()).level], ['all', 'all']);
      await page.unroute('**/api/push/mutes');
    });

    await check('settings: muting in another tab does not bring the old level back', async () => {
      const tab = await ctx.newPage();
      await tab.goto(base);
      await tab.waitForFunction(() => deviceLevel === 'all');
      await page.click('#push-level [data-level="needs"]');
      ok(await until(async () => (await stored()).level === 'needs'));
      await tab.evaluate((s) => toggleWindowMute(s, 77), S);
      ok(await until(async () => (await stored()).mutedWindows.length === 1));
      eq((await stored()).level, 'needs');
      await tab.evaluate(() => openAppearanceDrawer());
      await tab.waitForFunction(() => deviceLevel === 'needs');
      await tab.evaluate((s) => toggleWindowMute(s, 77), S);
      await tab.close();
    });

    await check('a device the server has forgotten keeps its choice', async () => {
      const { id } = await api('/api/push/subscribe', d.sub);
      await api(`/api/push/subscribe/${id}`, undefined, 'DELETE');
      await page.reload();
      await page.waitForFunction(() => deviceLevel);
      eq([await page.evaluate(() => deviceLevel), (await stored()).level], ['needs', 'needs']);
      await page.evaluate(() => openAppearanceDrawer());
    });

    await check('the banner in the app goes by the same choice', async () => {
      await page.evaluate(() => { closeAppearanceDrawer(); });
      const other = await win('docs');
      await page.evaluate(([s, i]) => pickWindow(s, i), [S, (await win('api server')).index]);
      await page.waitForFunction(() => !document.body.classList.contains('drawer-open'));
      await other.works();
      await page.evaluate(() => refresh());
      await other.ends('Nothing to see.');
      await page.evaluate(() => refresh());
      ok(await page.isHidden('#need-banner'), `"needs me" shows no Done: ${await page.textContent('#need-body')}`);
      await other.works();
      await page.evaluate(() => refresh());
      await other.ends('Ready.\n\nShall I merge it?');
      await page.evaluate(() => refresh());
      await page.waitForSelector('#need-banner:not([hidden])');
      eq(await page.textContent('#need-body'), 'Asks you · Shall I merge it?');
      if (args.shots) await page.screenshot({ path: path.join(args.shots, 'banner.png') });
    });

    await check('the banner: a finished turn is news once its command has ended', async () => {
      const other = await win('docs');
      await page.evaluate(() => { hideNeed(); return choosePush({ level: 'finished' }); });
      await other.works();
      await page.evaluate(() => refresh());
      await other.ends('Soaking.', 'shell');
      await page.evaluate(() => refresh());
      ok(await page.isHidden('#need-banner'), 'not while it runs');
      await other.does({ screen: SCREEN.quiet, status: 'idle' });
      await page.evaluate(() => refresh());
      await page.waitForSelector('#need-banner:not([hidden])');
      eq(await page.textContent('#need-body'), 'Done · Soaking.');
      await page.evaluate(() => hideNeed());
    });

    await check('the service worker: a request takes the unread "Done" away, a group the older group', async () => {
      const cdp = await ctx.newCDPSession(page);
      let reg = null;
      cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => { for (const r of e.registrations) if (!r.isDeleted) reg = r.registrationId; });
      await cdp.send('ServiceWorker.enable');
      ok(await until(() => reg), 'no service worker');
      const deliver = (m) => cdp.send('ServiceWorker.deliverPushMessage', { origin: base, registrationId: reg, data: JSON.stringify(m) });
      const shown = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((x) => `${x.tag}: ${x.title}`).sort());
      const becomes = async (want, m) => { await until(async () => JSON.stringify(await shown()) === JSON.stringify(want), 4000); eq(await shown(), want, m); };
      const win1 = `win-${S}-1`, ask1 = `ask-${S}-1`;
      await deliver({ title: 'api', body: 'Done', tag: win1, data: { session: S, index: 1 } });
      await becomes([`${win1}: api`]);
      await deliver({ title: 'api', body: 'Needs permission', tag: ask1, renotify: true, replaces: [win1, `${ask1}-again`], data: { session: S, index: 1 } });
      await becomes([`${ask1}: api`]);
      // Both at once, as to a phone that is back in reach: the newer one stays.
      await Promise.all([
        deliver({ title: '3 terminals finished', body: 'a, b, c', tag: 'finished-2', renotify: true, replaces: [win1], data: { list: true, at: 2000 } }),
        deliver({ title: '2 terminals finished', body: 'a, b', tag: 'finished-1', renotify: true, replaces: [win1], data: { list: true, at: 1000 } }),
      ]);
      await becomes([`${ask1}: api`, 'finished-2: 3 terminals finished'], 'and leaves the request');
      // An older "Done" that comes late does not take a request away.
      const win2 = `win-${S}-2`, ask2 = `ask-${S}-2`;
      await Promise.all([
        deliver({ title: 'docs', body: 'Needs permission', tag: ask2, renotify: true, replaces: [win2], data: { session: S, index: 2, at: 4000 } }),
        deliver({ title: 'docs', body: 'Done', tag: win2, replaces: [ask2], data: { session: S, index: 2, at: 3000 } }),
      ]);
      ok(await until(async () => (await shown()).includes(`${ask2}: docs`)), 'the request is shown');
      await sleep(400);
      ok((await shown()).includes(`${ask2}: docs`), 'the request stays');
      await deliver({ title: 'no tag', renotify: true });
      ok(await until(async () => (await shown()).some((x) => /no tag/.test(x))), 'renotify without a tag is no error');
    });

    await check('the service worker: a quiet message takes what was answered away, and itself', async () => {
      const cdp = await ctx.newCDPSession(page);
      let reg = null;
      cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => { for (const r of e.registrations) if (!r.isDeleted) reg = r.registrationId; });
      await cdp.send('ServiceWorker.enable');
      ok(await until(() => reg), 'no service worker');
      const deliver = (m) => cdp.send('ServiceWorker.deliverPushMessage', { origin: base, registrationId: reg, data: JSON.stringify(m) });
      await page.goto(`${base}/offline.html`); // (the app is closed)
      const shown = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((x) => x.tag).sort());
      const kept = () => page.evaluate(async () => (await (await caches.match('/sw-needs')).json()).count);
      await page.evaluate(async () => { for (const x of await (await navigator.serviceWorker.ready).getNotifications()) x.close(); });
      ok(await until(async () => !(await shown()).length), 'the ones from before close');
      await sleep(300);
      const T = Date.now();
      const ask = (i, at, needs) => ({ title: `t${i}`, body: 'Needs permission', tag: `ask-${S}-${i}`, renotify: true, needs, data: { session: S, index: i, kind: 'permission', tier: 'high', at } });
      const quiet = (at, needs) => ({ title: 'x', tag: 'settled', silent: true, needs, data: { list: true, kind: 'settled', tier: 'quiet', at } });
      const becomes = async (want, m) => { await until(async () => JSON.stringify(await shown()) === JSON.stringify(want), 4000); await sleep(200); eq(await shown(), want, m); };
      await deliver(ask(81, T, { count: 1, over: [] }));
      await becomes([`ask-${S}-81`]); // (this browser drops the second of two at once)
      await deliver(ask(82, T + 1, { count: 2, over: [] }));
      await becomes([`ask-${S}-81`, `ask-${S}-82`]);
      await deliver(quiet(T + 10, { count: 1, over: [`${S}:81`] }));
      await becomes([`ask-${S}-82`]);
      eq(await kept(), 1);
      await deliver(quiet(T + 20, { count: 0, over: [`${S}:81`, `${S}:82`] }));
      await becomes([]);
      // A phone back in reach gets the request after the news that it is over.
      await deliver(ask(82, T + 5, { count: 2, over: [] }));
      await sleep(300);
      await becomes([], 'the late one goes');
      eq(await kept(), 0, 'and does not bring its number back');
    });
    await page.goto(base); // whatever became of that: the next ones need the app
    await page.waitForFunction(() => deviceLevel);

    await check('the open app sets the number itself, tells the server, and clears answered notifications', async () => {
      const w = await win('docs');
      await w.works();
      await page.waitForFunction(() => window.iconNumber !== undefined);
      const was = await page.evaluate(() => refresh().then(() => window.iconNumber));
      const told = [];
      const listen = (r) => { if (/push\/badge/.test(r.url())) told.push(r.postDataJSON().count); };
      page.on('request', listen);
      await w.asks('bash');
      await page.evaluate(() => refresh());
      await page.waitForFunction((x) => window.iconNumber === x, was + 1);
      await page.evaluate(async ([s, i]) => (await navigator.serviceWorker.ready).showNotification('docs', { tag: 'mine', data: { session: s, index: i, tier: 'high', at: Date.now() - 60000 } }), [S, w.index]);
      const there = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).some((x) => x.tag === 'mine'));
      await page.evaluate(() => refresh());
      await sleep(300);
      ok(await there(), 'unanswered, it stays');
      await w.works();
      await page.evaluate(() => refresh());
      await page.waitForFunction((x) => window.iconNumber === x, was);
      ok(await until(async () => !(await there())), 'answered, it goes');
      ok(await until(() => told.length === 2), JSON.stringify(told));
      eq(told, [was + 1, was]);
      page.off('request', listen);
    });

    await check('a tap on "3 terminals finished" shows the list', async () => {
      await page.evaluate(() => closeDrawer());
      await page.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'open-list' } })));
      await page.waitForFunction(() => document.body.classList.contains('drawer-open'));
      await page.evaluate(() => localStorage.setItem('uptelier:open-last', '1'));
      const fresh = await ctx.newPage();
      await fresh.goto(`${base}/?list=1`);
      await fresh.waitForFunction(() => document.body.classList.contains('drawer-open') && currentSession === null);
      await fresh.close();
    });
    await check('that tap: over an open sheet, and beside a terminal on a wide screen', async () => {
      const tap = () => page.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'open-list' } })));
      await page.evaluate(([s, i]) => pickWindow(s, i), [S, (await win('api server')).index]);
      await page.evaluate(() => openAppearanceDrawer());
      await tap();
      eq(await page.evaluate(() => [document.body.classList.contains('drawer-open'), backStack.map((x) => x.name).join()]), [true, 'session,drawer']);
      await page.evaluate(() => closeDrawer());
      await page.setViewportSize({ width: 1300, height: 800 });
      await tap();
      const other = await win('docs');
      await other.works();
      await page.evaluate(() => refresh());
      await other.asks('bash');
      await page.evaluate(() => refresh());
      await page.waitForSelector('#need-banner:not([hidden])');
      eq(await page.textContent('#need-body'), 'Needs permission · Bash command: sudo apt install verilator');
    });
    await check('no script errors', async () => eq(errors, []));
  } finally { await browser.close(); }
}

(async () => {
  let push = null;
  try {
    for (const d of ['bin', 'ctl', 'claude/sessions']) fs.mkdirSync(path.join(DIR, d), { recursive: true });
    fs.writeFileSync(path.join(DIR, 'bin', 'claude'), STANDIN, { mode: 0o755 });
    if (ENGINE === 'tmux') { // the real one, but for a moment (see "does not answer")
      const real = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim();
      const deaf = path.join(DIR, 'ctl', 'deaf');
      fs.writeFileSync(path.join(DIR, 'bin', 'tmux'), `#!/bin/sh\ncase " $* " in *" list-windows "*) if [ -e '${deaf}' ]; then : > '${path.join(DIR, 'ctl', 'was-deaf')}'; exit 1; fi;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
      env.PATH = `${path.join(DIR, 'bin')}${path.delimiter}${process.env.PATH}`;
    }
    push = await pushService();
    await startServer();
    for (const d of Object.keys(LEVELS)) {
      await api('/api/push/subscribe', device(d, push.address().port).sub);
      if (d !== 'phone') await api('/api/push/mutes', { endpoint: devices[d].endpoint, level: LEVELS[d] }, 'PATCH'); // (the phone has what one starts with)
    }
    if (args.part === 'browser') { device('browser', push.address().port); await browserChecks(); } else await examples(args.part);
    for (const [d, c] of Object.entries(totals)) console.log(`sent ${d} ${c}`);
  } catch (e) {
    console.error(e); results.push(false);
    if (server) console.error(server.log.slice(-2000));
  } finally {
    if (args.log && server) console.log(server.log);
    if (server) await stopServer().catch(() => server.kill('SIGKILL'));
    if (ENGINE === 'tmux') endTmux(env);
    else spawnSync(process.execPath, [path.join(SERVER, 'bin', 'uptel'), `--ns=${NS}`, `--state-dir=${env.UPTELD_STATE_DIR}`, 'shutdown'], { env, timeout: 10000 });
    if (push) { push.closeAllConnections(); push.close(); }
    await sleep(300);
    await fs.promises.rm(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const bad = results.filter((x) => !x).length;
    if (!COMPARE) console.log(`${results.length - bad}/${results.length} passed`);
    process.exit(bad ? 1 : 0);
  }
})();
