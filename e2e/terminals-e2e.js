#!/usr/bin/env node
// Browser checks of starting terminals and moving between devices
// (public/terminals.js): choosing a shell, administrator terminals and their
// passphrase, continuing a Claude conversation, the "Open somewhere else"
// sheet, the list (what each terminal is called and which section it is in),
// and an update of the server under an open page.
// Self-contained: its own server, engine and records in a temp folder.
//
//   node e2e/terminals-e2e.js [--engine=native|tmux] [--only=name] [--shots=DIR]

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { chromium, devices } = require('playwright');
const { hashPassphrase } = require('../lib/upteld/guard');
const { adminPaths } = require('../lib/upteld/admin');
const { endTmux } = require('../scripts/lib/end-tmux');

const usageStandIn = require('./stand-ins/usage');
const ROOT = path.resolve(__dirname, '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v === undefined ? true : v]; }));
const ENGINE = args.engine || 'native';
const WIN = process.platform === 'win32';
const PASS = 'correct horse 9';
const S = 'claude-hub';
const DIR = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-te-')));
const NS = `te-${process.pid}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ID = '11111111-2222-4333-8444-555555555555';
const project = path.join(DIR, 'robot arm');

const env = {
  ...process.env, UPTELIER_ENGINE: ENGINE, UPTELIER_HOST: '127.0.0.1', UPTELIER_UPTELD_NS: NS, UPTELIER_TMUX_MIRROR: '0',
  UPTELD_STATE_DIR: path.join(DIR, 'state'), TMUX_TMPDIR: DIR, UPLOAD_DIR: path.join(DIR, 'up'), PUSH_ENABLED: '0',
  UPTELIER_AGENT_SESSIONS_DIR: path.join(DIR, 'rec'), UPTELIER_SESSION_CWD: DIR, UPTELIER_ADMIN_DIR: path.join(DIR, 'admin'),
  CLAUDE_CONFIG_DIR: path.join(DIR, 'claude'), HOME: DIR, USERPROFILE: DIR, UPTELIER_PUBLIC_URL: 'https://workstation.example.ts.net',
  // Stand in for the agents: they print how they were started, and answer what is left of their plans.
  PATH: `${path.join(DIR, 'bin')}${path.delimiter}${process.env.PATH}`,
  // On Windows the daemon is normally started outside this process's environment.
  UPTELD_SPAWN: 'detached',
  UPTELIER_SHELLS: JSON.stringify({ plain: { label: 'Plain sh', cmd: WIN ? 'cmd.exe' : '/bin/sh' } }), SHELL: '/bin/bash',
  UPTELIER_TOOLS: JSON.stringify({ codex: { label: 'Codex', cmd: 'codex' }, agy: { label: 'Antigravity', cmd: 'agy' } }),
  STANDIN_USAGE: JSON.stringify({ claude: { session: 37, week: 64 }, codex: { primary: 97, secondary: 81 }, copilot: 'signedout', agy: { gemini: 1 } }), UPTELIER_AGY_DIR: path.join(DIR, 'agy'),
};
for (const k of ['TMUX', 'TMUX_PANE', 'UPTEL_WINDOW', 'HEARTH_WINDOW', 'UPTELD_NS', 'HEARTHD_NS']) delete env[k];

const kids = [];
const start = (a, extra) => { const p = spawn(process.execPath, a, { cwd: ROOT, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] }); p.log = ''; for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { p.log += d; }); kids.push(p); return p; };
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => r(n)); }); });
async function until(fn, ms = 10000) { const end = Date.now() + ms; for (;;) { let v; try { v = await fn(); } catch (_) { v = null; } if (v || Date.now() > end) return v; await sleep(80); } }

async function setup() {
  fs.mkdirSync(project);
  usageStandIn.install(path.join(DIR, 'bin'));
  fs.mkdirSync(path.join(DIR, 'agy', 'conversations', 'x'), { recursive: true });
  // A login shell (tmux) rebuilds PATH from /etc/profile; this one comes last.
  fs.writeFileSync(path.join(DIR, '.bash_profile'), `PATH="${path.join(DIR, 'bin')}:$PATH"\n`);
  const proj = path.join(DIR, 'claude', 'projects', '-robot');
  fs.mkdirSync(proj, { recursive: true });
  const file = path.join(proj, `${ID}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd: project, uuid: 'u1', timestamp: new Date().toISOString(), message: { role: 'user', content: 'Make the "gripper" bracket <b>thicker</b>' } })}\n`);
  const old = new Date(Date.now() - 3 * 3600e3); fs.utimesSync(file, old, old);
  const p = adminPaths({ ns: NS, env });
  fs.mkdirSync(path.dirname(p.passphrase), { recursive: true });
  fs.writeFileSync(p.passphrase, await hashPassphrase(PASS));
  start([path.join(ROOT, 'lib', 'upteld', 'upteld.js'), `--ns=${p.ns}`, `--state-dir=${p.stateDir}`, `--guard=${p.passphrase}`, `--parent-pid=${process.pid}`]);
  return p;
}

const results = [];
async function check(name, fn) {
  if (args.only && !name.includes(args.only)) return;
  try { await fn(); results.push(true); console.log(`PASS ${name}`); } catch (e) {
    results.push(false); console.log(`FAIL ${name}\n     ${String(e.stack || e).split('\n').slice(0, 6).join('\n     ')}`);
    if (args.shots) await page.screenshot({ path: path.join(args.shots, `fail-${results.length}.png`) }).catch(() => {});
  }
}
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || 'not equal'}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
const ok = (v, m) => { if (!v) throw new Error(m || 'expected something truthy'); };
// Administrator terminals belong to the native engine (the default on Windows).
const adminCheck = (name, fn) => (ENGINE === 'native' ? check(name, fn) : null);
let page;
const shot = async (name) => { if (args.shots) { await sleep(350); await page.screenshot({ path: path.join(args.shots, `${name}.png`) }); } };

// The list, against a stand-in for Claude at work: it says its process id,
// sets its terminal's title and asks a question, each on a word typed into it.
async function listChecks({ browser, base, errors }) {
  if (WIN) return; // (no way there to give a stand-in its name)
  const repo = path.join(DIR, 'gripper'), tree = path.join(DIR, 'gripper-thicker');
  const wins = {};
  const post = (url, body, method = 'POST') => fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const type = (w, text) => post(`/api/paste/${S}/${w.index}`, { text, submit: true });
  const screen = (w) => fetch(`${base}/api/capture/${S}/${w.index}`).then((r) => r.text());
  const note = (w) => path.join(DIR, 'claude', 'sessions', `${w.pid}.json`);
  // What Claude Code writes about a session: its own name for it ('auto') or the user's ('user').
  const record = (w, name, nameSource) => fs.writeFileSync(note(w), JSON.stringify({ pid: w.pid, sessionId: `5e55105e-0000-4000-8000-${String(w.pid).padStart(12, '0')}`, cwd: w.cwd, kind: 'interactive', name, nameSource }));
  const old = page;
  // Everything the list shows, top to bottom.
  const list = () => page.evaluate(() => [...document.querySelectorAll('#window-list > *')].map((e) => {
    const b = e.querySelector('.list-group-btn'), t = (q) => (e.querySelector(q) || {}).textContent;
    return e.matches('.swipe-container') ? { row: t('.window-title'), about: t('.window-path'), index: +e.dataset.index, session: e.dataset.session }
      : { head: t('.lg-name'), n: +t('.lg-count'), open: b ? b.getAttribute('aria-expanded') === 'true' : null, says: b ? b.getAttribute('aria-label') : '', flag: !!b && b.querySelector('.lg-need').getClientRects().length > 0 };
  }));
  const row = async (w) => (await list()).find((x) => x.session === S && x.index === w.index);
  // The rows under a header.
  const under = async (name) => { const l = await list(), at = l.findIndex((x) => x.head === name), end = l.findIndex((x, i) => i > at && x.head !== undefined); return at === -1 ? null : l.slice(at + 1, end === -1 ? undefined : end).map((x) => x.index).sort((a, b) => a - b); };
  const head = async (name) => (await list()).find((x) => x.head === name);
  const called = async (w, name) => ok(await until(async () => (await row(w) || {}).row === name, 15000), `want the row to say ${JSON.stringify(name)}: ${JSON.stringify(await list())}`);
  const all = (...w) => w.map((x) => x.index).sort((a, b) => a - b);
  const load = async () => { await page.goto(base); await page.waitForSelector('#window-list .list-group'); await page.evaluate(() => openDrawer()); };

  await check('the list: a row says what Claude calls its session, and follows a rename', async () => {
    const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...a], { env, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${a[0]}: ${r.stderr}`); };
    git('init', '-q', repo); git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'x'); git('-C', repo, 'worktree', 'add', '-q', tree);
    fs.mkdirSync(path.join(DIR, 'claude', 'sessions'), { recursive: true });
    const agent = path.join(DIR, 'desk', 'claude');
    fs.mkdirSync(path.dirname(agent));
    fs.writeFileSync(agent, `#!/bin/bash
echo "PID:$$:"
while IFS= read -r l; do case "$l" in
  'title '*) printf '\\033]2;%s\\007' "\${l#title }";;
  ask) printf '\\n Bash command\\n\\n   make all\\n\\n Do you want to proceed?\\n ❯ 1. Yes\\n   2. No\\n';;
  clear) printf '\\033[2J\\033[H';;
esac; done
`, { mode: 0o755 });
    page = await (await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined })).newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(() => { if (window !== top) return; if (!localStorage.getItem('uptelier:list-sort')) localStorage.setItem('uptelier:list-sort', 'dir'); localStorage.setItem('uptelier:open-last', '0'); });
    for (const [k, cwd] of [['main', repo], ['tree', tree], ['other', project]]) {
      const w = wins[k] = { ...await post(`/api/session/${S}`, { tool: 'shell', cwd }), cwd };
      ok(Number.isInteger(w.index), `not started: ${JSON.stringify(w)}`);
      await until(async () => (await screen(w)).trim());
      await type(w, agent);
      const m = await until(async () => /PID:(\d+):/.exec(await screen(w)));
      ok(m, await screen(w));
      w.pid = +m[1];
    }
    const w = wins.main;
    await type(w, 'title ✳ From the title');
    record(w, 'Thicker gripper bracket', 'auto');
    record(wins.tree, 'Try it in steel', 'auto');
    record(wins.other, 'Wire the wrist', 'auto');
    await load();
    await called(w, 'Thicker gripper bracket');
    await called(wins.tree, 'Try it in steel');
    // The row there now is the one that changes: no reload, no new row.
    await page.evaluate((i) => { window.theRow = document.querySelector(`.swipe-container[data-session="claude-hub"][data-index="${i}"]`); }, w.index);
    record(w, 'Bracket, my way', 'user');
    await called(w, 'Bracket, my way');
    ok(await page.evaluate(() => window.theRow && window.theRow.isConnected && /my way/.test(window.theRow.textContent)), 'the row was replaced');
    await page.evaluate(([s, i]) => openWindowSheet(s, i), [S, w.index]);
    await page.waitForSelector('#window-sheet.open');
    eq(await page.$eval('#ws-title', (e) => [e.value, e.placeholder]), ['', 'Bracket, my way']);
    ok(/Bracket, my way \(the name it has in Claude\)/.test(await page.textContent('#ws-facts')), await page.textContent('#ws-facts'));
    // The hint about it is read out only where there is a topic.
    const hint = (topic) => page.evaluate(([s, i, topic]) => {
      const w = lastWindows.find((x) => x.session === s && x.index === i), was = w.topic;
      w.topic = topic; openWindowSheet(s, i); w.topic = was;
      return [document.getElementById('ws-title').getAttribute('aria-describedby'), document.getElementById('ws-follow').hidden];
    }, [S, w.index, topic]);
    eq([await hint('x'), await hint('')], [['ws-follow', false], [null, true]]);
    await page.click('#window-sheet [data-ws="cancel"]');
  });

  await check('the details sheet: the session\'s ID to copy, and the one for messages with Remote Control on', async () => {
    const w = wins.main, id = `5e55105e-0000-4000-8000-${String(w.pid).padStart(12, '0')}`;
    const remote = (bridgeSessionId) => fs.writeFileSync(note(w), JSON.stringify({ ...JSON.parse(fs.readFileSync(note(w), 'utf8')), bridgeSessionId }));
    const open = async (x) => {
      await page.evaluate(([s, i]) => openWindowSheet(s, i), [S, x.index]);
      await page.waitForSelector('#ht-session .ht-cmd');
      const r = await page.evaluate(() => [[...document.querySelectorAll('#ht-session code')].map((c) => c.textContent), !!document.querySelector('#ht-session .ht-note')]);
      return r;
    };
    eq(await open(w), [[id], true]);
    await page.click('#window-sheet [data-ws="cancel"]');
    remote('cse_01RemoteXyz');
    eq(await open(w), [[id, 'session_01RemoteXyz'], false]);
    await page.locator('#ht-session').scrollIntoViewIfNeeded();
    await shot('session-id');
    await page.click('#ht-session .ht-copy');
    ok(await until(async () => /Copied/.test(await page.textContent('#ht-session .ht-copy'))), 'not copied');
    // Two sheets in a row: the second one's answer, whichever comes last.
    await page.evaluate(([s, a, b]) => { openWindowSheet(s, a); openWindowSheet(s, b); }, [S, w.index, wins.other.index]);
    await sleep(500);
    eq(await page.$$eval('#ht-session code', (c) => c.map((x) => x.textContent)), [id.replace(/\d{12}$/, String(wins.other.pid).padStart(12, '0'))]);
    await page.click('#window-sheet [data-ws="cancel"]');
    remote(null);
  });

  await check('the list: without a name from Claude, the terminal\'s title', async () => {
    fs.unlinkSync(note(wins.main));
    await called(wins.main, 'From the title');
    const w = (await (await fetch(`${base}/api/windows`)).json()).find((x) => x.session === S && x.index === wins.main.index);
    eq([w.topic, w.topicSource, 'termTitle' in w], ['From the title', 'terminal', false]);
    // One that says only which program runs is no better than the window's name.
    await type(wins.main, 'title ✳ Claude Code');
    await called(wins.main, w.name);
    await type(wins.main, 'title ✳ From the title');
    await called(wins.main, 'From the title');
  });

  await check('the list: a name given here wins; without it the topic is back', async () => {
    const name = async (text) => {
      await page.click(`.swipe-container[data-session="${S}"][data-index="${wins.main.index}"] .row-more`);
      await page.waitForSelector('#window-sheet.open');
      await page.fill('#ws-title', text);
      await page.click('#window-sheet [data-ws="save"]');
    };
    await name('The bracket');
    await called(wins.main, 'The bracket');
    record(wins.main, 'Something else', 'user');
    await sleep(4000); // (a status round and a poll)
    eq((await row(wins.main)).row, 'The bracket');
    await name('');
    await called(wins.main, 'Something else');
  });

  await check('the list: a repo and its worktree are one section, another folder its own', async () => {
    ok(await until(async () => (await under('gripper') || []).length === 2), JSON.stringify(await list()));
    eq(await under('gripper'), all(wins.main, wins.tree));
    ok((await under('robot arm')).includes(wins.other.index), JSON.stringify(await list()));
    eq(await head('gripper-thicker'), undefined, 'a section for the worktree');
    ok(/ · Claude( Code)? · gripper-thicker$/.test((await row(wins.tree)).about), (await row(wins.tree)).about);
    ok(!/gripper/.test((await row(wins.main)).about), (await row(wins.main)).about);
    await shot('list');
  });

  await check('the list: the old "Folder" order is A–Z', async () => {
    eq(await page.evaluate(() => localStorage.getItem('uptelier:list-sort')), 'dir', 'what was saved');
    eq(await page.$$eval('#drawer-sort .seg-btn', (b) => b.map((x) => [x.dataset.sort, x.getAttribute('aria-pressed')])), [['needs', 'false'], ['recent', 'false'], ['az', 'true']]);
    const heads = (await list()).filter((x) => x.head && x.head !== 'Shells').map((x) => x.head);
    eq(heads, heads.slice().sort((a, b) => a.localeCompare(b)));
  });

  await check('the list: a collapsed section stays so, and says what waits in it', async () => {
    const tap = () => page.tap('.list-group-btn:has(.lg-name:text-is("gripper"))');
    await tap();
    eq([await under('gripper'), (await head('gripper')).open, (await head('gripper')).n], [[], false, 2]);
    await load();
    ok(await until(async () => (await head('gripper') || {}).open === false), 'open again after a reload');
    eq([await under('gripper'), (await head('gripper')).flag], [[], false]);
    ok((await under('robot arm')).includes(wins.other.index), 'the others are not closed');
    await type(wins.tree, 'ask');
    ok(await until(async () => (await head('gripper')).flag, 15000), `not flagged: ${JSON.stringify(await list())}`);
    ok(/1 needs you/.test((await head('gripper')).says), (await head('gripper')).says);
    await shot('list-collapsed');
    // In the order that is for it, it is at the top and out of the closed section.
    await page.tap('#drawer-sort [data-sort="needs"]');
    ok((await under('Needs you')).includes(wins.tree.index), JSON.stringify(await list()));
    eq((await head('gripper')).n, 1);
    await page.tap('#drawer-sort [data-sort="az"]');
    await tap();
    eq(await under('gripper'), all(wins.main, wins.tree));
    ok(/Needs permission/.test((await row(wins.tree)).about), (await row(wins.tree)).about);
    await type(wins.tree, 'clear');
    ok(await until(async () => !/Needs/.test((await row(wins.tree)).about), 15000), (await row(wins.tree)).about);
  });

  // These draw lists of their own: evaluate() runs between two polls.
  const drawn = (fn) => page.evaluate(`(() => {
    const real = lastWindows, order = getSort(), closed = localStorage.getItem(COLLAPSED_KEY);
    const W = (index, dir, status = 'idle') => ({ session: 's', index, name: 'n' + index, title: '', topic: 'T' + index, path: dir, project: { key: dir, name: dir.split('/').pop(), sub: '' }, kind: 'agent', agent: 'claude', status, ask: null });
    const focus = (q) => document.querySelector(q).focus();
    const at = () => { const e = document.activeElement, r = e.closest('.swipe-container'); return e.dataset.section || (r ? +r.dataset.index : e.tagName); };
    try { return (${fn})({ W, focus, at }); } finally {
      if (closed === null) localStorage.removeItem(COLLAPSED_KEY); else localStorage.setItem(COLLAPSED_KEY, closed);
      localStorage.setItem(SORT_KEY, order); renderWindows(real);
    }
  })()`);

  await check('the list: the focus stays in it when its row or header goes', async () => {
    eq(await drawn(({ W, focus, at }) => {
      const seen = [];
      localStorage.setItem(SORT_KEY, 'needs');
      saveCollapsed({ '/x/b': Date.now() });
      renderWindows([W(1, '/x/a'), W(2, '/x/a'), W(4, '/x/b', 'done'), W(5, '/x/b')]);
      focus('[data-index="4"] .window-info');
      renderWindows([W(1, '/x/a'), W(2, '/x/a'), W(4, '/x/b'), W(5, '/x/b')]);
      seen.push(at()); // answered elsewhere: now in the closed section
      focus('[data-section="/x/a"]');
      renderWindows([W(1, '/x/a', 'done'), W(2, '/x/a', 'done'), W(4, '/x/b'), W(5, '/x/b')]);
      seen.push(at()); // no section any more: the row that was next
      focus('[data-section="/x/b"]');
      renderWindows([W(1, '/x/a', 'done')]);
      seen.push(at()); // nothing below it
      return seen;
    }), ['/x/b', 1, 1]);
  });

  await check('the list: sections collapse where storage is full', async () => {
    eq(await drawn(({ W }) => {
      const set = Storage.prototype.setItem, seen = [];
      const open = () => document.querySelector('[data-section="/x/a"]').getAttribute('aria-expanded');
      renderWindows([W(1, '/x/a')]);
      Storage.prototype.setItem = function (k, v) { if (k === COLLAPSED_KEY) throw new Error('full'); return set.call(this, k, v); };
      try { toggleSection('/x/a'); seen.push(open()); toggleSection('/x/a'); seen.push(open()); } finally { Storage.prototype.setItem = set; }
      toggleSection('/x/a'); seen.push(open(), collapsedNow, Object.keys(JSON.parse(localStorage.getItem(COLLAPSED_KEY))).includes('/x/a'));
      return seen;
    }), ['false', 'true', 'false', null, true]);
  });

  await check('the list: projects of one name are told apart; what waits says its project first', async () => {
    eq(await drawn(({ W }) => {
      const names = (...keys) => [...projectNames(keys.map((k, i) => { const w = W(i, k); w.project.name = w.project.name.replace(/\.git$/, ''); return w; })).values()];
      localStorage.setItem(SORT_KEY, 'needs');
      renderWindows([W(1, '/x/a', 'done')]);
      return [names('/x/p', '/x/p.git'), names('/x/p.git'), names('/x/web', '/y/web'), /^[^·]+ · a · Claude/.test(document.querySelector('[data-index="1"] .window-path').textContent)];
    }), [['p', 'p.git'], ['p'], ['x/web', 'y/web'], true]);
  });

  for (const w of Object.values(wins)) await fetch(`${base}/api/session/${S}/${w.index}`, { method: 'DELETE' });
  if (page !== old) { await page.context().close(); page = old; }
}

// An update of the server under a phone that has the page: a copy of the app in
// a folder of its own, whose page changes while it runs.
async function updateChecks({ browser, errors }) {
  const app = path.join(DIR, 'app');
  fs.mkdirSync(app);
  for (const f of fs.readdirSync(ROOT)) if (/\.(js|json|html)$/.test(f)) fs.copyFileSync(path.join(ROOT, f), path.join(app, f));
  for (const d of ['lib', 'node_modules']) fs.symlinkSync(fs.realpathSync(path.join(ROOT, d)), path.join(app, d), 'junction');
  fs.cpSync(path.join(ROOT, 'public'), path.join(app, 'public'), { recursive: true });
  const port = await freePort();
  const srv = start([path.join(app, 'server.js')], { UPTELIER_PORT: String(port) });
  const base = `http://127.0.0.1:${port}`;
  ok(await until(() => fetch(`${base}/api/hostname`).then((r) => r.ok), 20000), srv.log);
  const { index } = await fetch(`${base}/api/session/${S}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'shell', name: 'kept' }) }).then((r) => r.json());
  const here = `${base}/?s=${S}&i=${index}`;
  // Each version marks the page and its style sheet; `shown` is what a page has of the two.
  const files = ['index.html', 'style.css'].map((f) => [path.join(app, 'public', f), fs.readFileSync(path.join(app, 'public', f), 'utf8')]);
  const update = (n) => { fs.writeFileSync(files[0][0], files[0][1].replace('<body', `<body data-made="${n}"`)); fs.writeFileSync(files[1][0], `${files[1][1]}\n:root { --made: ${n}; }\n`); };
  const shown = (p) => p.evaluate(() => [document.body.dataset.made, getComputedStyle(document.documentElement).getPropertyValue('--made').trim()].join());
  const becomes = (p, want, ms) => until(async () => (await shown(p)) === want, ms);
  const open = async ({ worker, route } = {}) => {
    const ctx = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined });
    if (!worker) await ctx.addInitScript(() => { delete Navigator.prototype.serviceWorker; });
    const p = await ctx.newPage();
    p.setDefaultTimeout(6000);
    // Each time the page starts, not each 'load': one that finds out early that
    // it is old is gone before that.
    p.loads = 0;
    await ctx.exposeBinding('pageStarts', () => { p.loads++; });
    await ctx.addInitScript(() => { if (window === top && location.protocol === 'http:') window.pageStarts(); });
    p.on('pageerror', (e) => errors.push(e.message));
    if (route) await p.route('**/api/reload-events*', route);
    await p.goto(here);
    await p.waitForFunction(() => currentSession !== null);
    return p;
  };
  const done = (p) => p.context().close();

  // The browser goes back to a page as it is in its cache, without a question to
  // the server: so does iOS when it brings an installed app back.
  for (const [name, worker] of [['it finds out by itself', false], ['the service worker asks the server', true]]) {
    await check(`update: a page brought back from the cache is today's (${name})`, async () => {
      update(1);
      const p = await open({ worker });
      if (worker) { await p.waitForFunction(() => navigator.serviceWorker.controller); await p.reload(); }
      await becomes(p, '1,1');
      eq(await shown(p), '1,1');
      await p.goto('about:blank');
      update(2);
      await sleep(500); // the server has told everyone who was there
      p.loads = 0;
      await p.goBack();
      ok(await becomes(p, '2,2'), `still ${await shown(p)}`);
      await sleep(1500);
      eq([await shown(p), p.loads], ['2,2', worker ? 1 : 2], 'page and styles, loads');
      eq(await p.evaluate(() => [currentSession, currentIndex]), [S, index]);
      await done(p);
    });
  }

  await check('update: an open page waits for what is being written, asked or sent', async () => {
    update(1);
    const p = await open();
    await p.waitForFunction(() => !document.getElementById('chat-view').hidden).catch(() => {});
    const stays = async (what) => { await sleep(3500); eq([await shown(p), p.loads], ['1,1', 1], what); };
    await p.evaluate(() => { const t = document.createElement('textarea'); t.id = 'half'; t.value = 'half a sentence'; t.style.cssText = 'position:fixed;top:0;z-index:9999'; document.body.append(t); });
    update(2);
    await stays('text');
    await p.evaluate(() => { openAppearanceDrawer(); document.getElementById('half').remove(); });
    await stays('a dialog');
    let answer;
    await p.route('**/api/upload/**', (r) => { answer = () => r.fulfill({ json: { path: '/x.png' } }); });
    await p.setInputFiles('#upload-input', { name: 'x.png', mimeType: 'image/png', buffer: Buffer.alloc(8) });
    ok(await until(() => answer), 'no upload');
    await p.evaluate(() => closeAppearanceDrawer());
    await stays('an upload');
    await answer();
    ok(await becomes(p, '2,2'), `still ${await shown(p)}`);
    await sleep(1500);
    eq(p.loads, 2, 'loads');
    await done(p);
  });

  await check('update: a page that stays the same is not reloaded for ever', async () => {
    const p = await open({ route: (r) => r.fulfill({ contentType: 'text/event-stream', body: 'retry: 100\nevent: version\ndata: never\n\n' }) });
    ok(await until(() => p.loads === 2, 5000), `${p.loads} loads`);
    await sleep(4000);
    eq(p.loads, 2, 'loads');
    await done(p);
  });

  // What tailscale serve answers while the server restarts.
  await check('update: a 502 during the restart does not end the connection', async () => {
    update(1);
    let bad = 2;
    const p = await open({ route: (r) => (bad-- > 0 ? r.fulfill({ status: 502, body: '' }) : r.continue()) });
    update(2);
    ok(await becomes(p, '2,2', 20000), `still ${await shown(p)}`);
    await done(p);
  });
  await fetch(`${base}/api/session/${S}/${index}`, { method: 'DELETE' });
}

async function main() {
  const p = await setup();
  ok(await until(() => fs.existsSync(p.token)), `the administrator upteld did not start: ${kids[0].log}`);
  const port = await freePort();
  const srv = start([path.join(ROOT, 'server.js')], { UPTELIER_PORT: String(port) });
  const base = `http://127.0.0.1:${port}`;
  ok(await until(() => fetch(`${base}/api/hostname`).then((r) => r.ok), 20000), srv.log);
  const windows = () => fetch(`${base}/api/windows`).then((r) => r.json());
  const screen = (s, i) => fetch(`${base}/api/capture/${s}/${i}`).then((r) => r.text());
  const browser = await chromium.launch();
  const phone = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined, permissions: ['clipboard-read', 'clipboard-write'] });
  page = await phone.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base);
  const at = () => page.evaluate(() => [currentSession, currentIndex]);
  const newSheet = async () => {
    await page.evaluate(() => createSession());
    await page.waitForSelector('#new-session-modal.open .ht-chip');
  };
  const home = async () => { await page.evaluate(() => { if (currentSession !== null) return goBack(); return null; }); await sleep(400); };

  await check('a new terminal opens by itself, in the shell that was picked', async () => {
    await newSheet();
    eq(await page.$$eval('.ht-chip', (b) => b.map((x) => x.textContent).includes('Plain sh')), true);
    await page.click('.ht-chip:has-text("Plain sh")');
    await shot('new-terminal');
    await page.fill('#new-session-name-input', 'My sh');
    await page.click('#new-session-tools [data-tool="shell"]');
    ok(await until(async () => (await at())[0] === S), 'it did not open');
    const [s, i] = await at();
    await fetch(`${base}/api/paste/${s}/${i}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: WIN ? 'echo sh=%COMSPEC%' : 'echo "sh=$0"', submit: true }) });
    ok(await until(async () => (WIN ? /sh=[A-Z]:\\.*cmd\.exe/i : /sh=\/bin\/sh/).test(await screen(s, i))), await screen(s, i));
    ok(await until(() => page.evaluate(() => /My sh/.test(document.getElementById('session-name').textContent))), 'wrong title');
  });

  await check('the picked shell is remembered; the sheet closes with Back', async () => {
    await home();
    await newSheet();
    eq(await page.$eval('.ht-chip[aria-checked="true"]', (b) => b.textContent), 'Plain sh');
    await page.click('.ht-chip >> nth=0');
    await page.goBack();
    ok(await until(() => page.evaluate(() => !document.querySelector('#new-session-modal.open'))));
  });

  await check('the buttons stay where they are once the sheet is open', async () => {
    const p2 = await phone.newPage();
    try {
      // The computer takes a moment to say which shells and conversations it has.
      await p2.route(/\/api\/(shells|agent-sessions|elevated)$/, async (r) => { await sleep(500); await r.continue().catch(() => { /* closed */ }); });
      await p2.goto(base);
      await sleep(1500);
      const top = () => p2.$eval('#new-session-tools [data-tool="shell"]', (b) => Math.round(b.getBoundingClientRect().top));
      await p2.evaluate(() => createSession());
      const first = await top();
      ok(first > 0, 'the sheet is not open');
      await sleep(1000);
      eq(await top(), first, 'the Shell button moved');
      ok(await p2.$('#new-session-modal.open .ht-chip'), 'and the choice of shells is there');
    } finally { await p2.close(); }
  });

  await check('the agents\u2019 buttons say how much each has left, and none of them moves', async () => {
    const see = () => page.$$eval('#new-session-tools [data-tool]', (l) => Object.fromEntries(l.map((b) => [b.dataset.tool, { note: (b.querySelector('.tool-left') || {}).textContent || '', fill: b.style.getPropertyValue('--left'), top: Math.round(b.getBoundingClientRect().top), h: Math.round(b.getBoundingClientRect().height), x: Math.round(b.querySelector('.tool-name').getBoundingClientRect().left), said: b.getAttribute('aria-label') || b.textContent }])));
    // Slow to answer, as the real ones are.
    let hold = true;
    await page.route('**/api/agent-usage', async (r) => (hold ? r.fulfill({ json: { usage: {}, pending: true } }) : r.continue()));
    await home(); await newSheet(); await sleep(600);
    const before = await see();
    eq(before.claude.note, '');
    hold = false;
    ok(await until(async () => { const s = await see(); return s.claude.note && s.codex.note && s.copilot.note && s.agy.note; }, 15000), JSON.stringify(await see()));
    const now = await see();
    eq([now.claude.note, now.claude.fill, now.copilot.note, now.copilot.fill, now.agy.note, now.shell.note], ['36% left', '36', 'Sign in', '', '100% left', '']);
    ok(/^3% left \u00b7 resets \d/.test(now.codex.note), now.codex.note);
    ok(/^Claude, 5 hours: 63% left, resets .*; week: 36% left/.test(now.claude.said), now.claude.said);
    for (const k of Object.keys(before)) eq([now[k].top, now[k].h, now[k].x], [before[k].top, before[k].h, before[k].x], `${k} moved`);
    await shot('usage');
    // Every width a phone has, and large text: on one line, inside the button.
    for (const [w, scale] of [[320, 1], [320, 1.4], [430, 1.4]]) {
      await page.setViewportSize({ width: w, height: 800 });
      await page.evaluate((s) => document.documentElement.style.setProperty('--ui-scale', s), scale);
      const bad = await page.$$eval('#new-session-tools [data-tool]', (l) => l.filter((b) => { const r = b.getBoundingClientRect(), n = b.querySelector('.tool-name').getBoundingClientRect(), u = b.querySelector('.tool-left'); const q = u && u.getBoundingClientRect(); return n.right > r.right || (q && q.width && (q.left < n.right || q.right > r.right)) || (u && u.textContent && q.width < 40); }).map((b) => b.textContent));
      eq(bad, [], `${w} px, text ${scale}`);
      // The time is there whole or not at all.
      const time = await page.$eval('#new-session-tools [data-tool="codex"] .tool-left', (u) => { const q = u.getBoundingClientRect(), t = u.children[1].getBoundingClientRect(); return t.top >= q.bottom - 1 ? 'gone' : t.left >= q.left - 1 && t.right <= q.right + 1 && u.scrollWidth <= u.clientWidth + 1 ? 'whole' : 'cut'; });
      eq(time, scale === 1 ? 'whole' : w === 320 ? 'gone' : time === 'cut' ? 'whole or gone' : time, `the time at ${w} px, text ${scale}`);
      if (w === 320) await shot(`usage-320-${scale}`);
    }
    await page.evaluate(() => document.documentElement.style.removeProperty('--ui-scale'));
    await page.setViewportSize({ width: 390, height: 664 });
    // The one that needs signing in starts like any other.
    await page.click('#new-session-tools [data-tool="copilot"]');
    ok(await until(async () => (await at())[0] === S), 'it did not open');
    const [s, i] = await at();
    ok(await until(async () => /COPILOT-ARGS/.test(await screen(s, i))), await screen(s, i));
    await page.unroute('**/api/agent-usage');
    await home(); // (the next checks wait for a terminal to open)
  });

  await check('a sheet with a field in it stands clear of the keyboard', async () => {
    const p2 = await phone.newPage();
    try {
      // iOS: the keyboard covers the page and only the visual viewport shrinks.
      await p2.addInitScript(() => {
        const vv = new EventTarget();
        for (const [k, get] of Object.entries({ offsetTop: () => 0, offsetLeft: () => 0, pageTop: () => 0, pageLeft: () => 0, scale: () => 1, width: () => innerWidth, height: () => innerHeight - (window.__kb || 0) })) Object.defineProperty(vv, k, { get });
        Object.defineProperty(window, 'visualViewport', { get: () => vv });
        window.keyboard = (px) => { window.__kb = px; vv.dispatchEvent(new Event('resize')); };
      });
      await p2.goto(base);
      await sleep(1200);
      const seen = (sel) => p2.$eval(sel, (e) => { const b = e.getBoundingClientRect(); const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return { top: b.top, bottom: b.bottom, free: visualViewport.height, hit: at === e || e.contains(at) }; });
      const clear = async (sel, what) => { const r = await seen(sel); ok(r.top >= 0 && r.bottom <= r.free && r.hit, `${what}: ${JSON.stringify(r)}`); };
      for (const kb of [300, 380]) { // with and without the bar over the keys
        await p2.evaluate(() => createSession());
        await p2.focus('#new-session-name-input');
        await p2.evaluate((n) => keyboard(n), kb);
        await sleep(250);
        eq(await p2.evaluate(() => [visualViewport.height, innerHeight - visualViewport.height]), [await p2.evaluate(() => innerHeight) - kb, kb], 'the stand-in for the keyboard');
        await clear('#new-session-name-input', `name field, ${kb}`);
        if (args.shots) await p2.screenshot({ path: path.join(args.shots, `keyboard-name-${kb}.png`) });
        await p2.$eval('#new-session-tools [data-tool="shell"]', (b) => b.scrollIntoView({ block: 'nearest' }));
        await clear('#new-session-tools [data-tool="shell"]', `Terminal button, ${kb}`);
        await p2.evaluate(() => keyboard(0));
        await sleep(100);
        eq(await p2.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--kb-gap').trim()), '0px');
        await p2.goBack(); await sleep(200);
        for (const [id, field, button, open] of [
          ['admin-sheet', '.ht-input', 'button[type="submit"]', () => { UptelTerminals.unlock(); }],
          ['input-modal', '#input-modal-input', '[data-input="ok"]', () => { inputDialog({ title: 'Rename' }); }],
        ]) {
          await p2.evaluate(open);
          await p2.waitForSelector(`#${id}.open`);
          await p2.focus(`#${id} ${field}`);
          await p2.evaluate((n) => keyboard(n), kb);
          await sleep(250);
          await clear(`#${id} ${field}`, `${id} field, ${kb}`);
          await clear(`#${id} ${button}`, `${id} button, ${kb}`);
          if (args.shots) await p2.screenshot({ path: path.join(args.shots, `keyboard-${id}-${kb}.png`) });
          await p2.evaluate(() => keyboard(0));
          await p2.goBack(); await sleep(250);
        }
      }
    } finally { await p2.close(); }
  });

  await check('a conversation from the desktop continues in its own folder', async () => {
    await newSheet();
    await page.waitForSelector('#ht-resume:not([hidden])');
    await page.click('#ht-resume');
    await page.waitForSelector('#recent-sheet.open .ht-row');
    await sleep(500);
    ok(await page.isVisible('#recent-sheet .ht-row'), 'the sheet closed again');
    eq(await page.$eval('.ht-row-title', (n) => n.textContent), 'Make the "gripper" bracket <b>thicker</b>');
    await shot('recent');
    // The real one must not start. Asked in a terminal of the app: what one
    // starts with (the daemon's environment, the user's profile) is its own.
    const probe = await (await fetch(`${base}/api/session/${S}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'shell' }) })).json();
    await until(async () => (await screen(S, probe.index)).trim());
    await fetch(`${base}/api/paste/${S}/${probe.index}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: WIN ? '"IT-IS:" + (Get-Command claude).Source + ":END"' : 'echo "IT-IS:$(command -v claude):END"', submit: true }) });
    const it = await until(async () => /IT-IS:([^"$]*?):END/.exec((await screen(S, probe.index)).replace(/\n/g, '')), 20000);
    ok(it && it[1].toLowerCase().startsWith(path.join(DIR, 'bin').toLowerCase()), `not run: a terminal would start ${it ? it[1] : 'an unknown claude'}, not the stand-in`);
    await fetch(`${base}/api/session/${S}/${probe.index}`, { method: 'DELETE' });
    ok(await until(async () => !(await windows()).some((w) => w.index === probe.index)), 'the probe is still there');
    const before = (await windows()).length;
    await page.click('#recent-sheet .ht-row');
    ok(await until(async () => (await windows()).length === before + 1), 'no new terminal');
    ok(await until(async () => (await at())[0] === S), 'it did not open');
    const [s, i] = await at();
    const got = await until(async () => { const t = (await screen(s, i)).replace(/\s+/g, ''); return /CLAUDE-ARGS:.*"?in.*robotarm/.test(t.split('CLAUDE-ARGS:').pop() && t) && t; });
    ok(got && got.split('CLAUDE-ARGS:').pop().includes(`--resume${ID}`), got || await screen(s, i));
    ok(got.split('CLAUDE-ARGS:').pop().includes(project.replace(/ /g, '')), got);
  });

  // One Uptelier didn't start: no hook tells its session, and nothing is sent.
  await check('a Claude that was already running shows its messages, not the terminal', async () => {
    if (WIN) return; // (no way there to give a stand-in its name)
    const id = '5e55105e-0000-4000-8000-00000000c1a0';
    const w = await (await fetch(`${base}/api/session/${S}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'shell', name: 'By hand' }) })).json();
    await until(async () => (await screen(S, w.index)).trim());
    const type = (text) => fetch(`${base}/api/paste/${S}/${w.index}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, submit: true }) });
    await type(`bash -c 'echo "PID:$$:"; exec -a claude sleep 300'`);
    const m = await until(async () => /PID:(\d+):/.exec(await screen(S, w.index)));
    ok(m, await screen(S, w.index));
    const conf = path.join(DIR, 'claude');
    let said = 0;
    const say = (role, content) => JSON.stringify({ type: role, uuid: `m${said++}`, sessionId: id, cwd: '/w/by hand', timestamp: new Date().toISOString(), message: { role, content } });
    fs.mkdirSync(path.join(conf, 'projects', '-w-by-hand'), { recursive: true });
    fs.writeFileSync(path.join(conf, 'projects', '-w-by-hand', `${id}.jsonl`), [say('user', 'asked at the desk'), ...Array.from({ length: 40 }, (_, i) => say('assistant', [{ type: 'text', text: `line ${i}` }])), say('assistant', [{ type: 'text', text: 'answered there' }])].join('\n') + '\n');
    fs.mkdirSync(path.join(conf, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(conf, 'sessions', `${m[1]}.json`), JSON.stringify({ pid: Number(m[1]), sessionId: id, cwd: '/w/by hand', kind: 'interactive', startedAt: Date.now() }));
    const p2 = await phone.newPage();
    try {
      await p2.goto(`${base}/?s=${S}&i=${w.index}`);
      const seen = await until(() => p2.evaluate(() => { const t = document.getElementById('cc-transcript'); return ccMode() && /asked at the desk[\s\S]*answered there/.test(t.innerText); }));
      ok(seen, await p2.evaluate(() => JSON.stringify([ccMode(), chat.target, nativeTerm.pane])));
      // (Told apart a moment later. In a shell's window the button never shows.)
      ok(await until(() => p2.evaluate(() => document.body.dataset.winKind === 'agent')), 'its window is taken for a shell');
      // On screen, not just the attribute: a class that sets display wins over it.
      ok(await until(() => p2.evaluate(() => !document.getElementById('cc-attach-btn').getClientRects().length)), '"Link transcript" is still offered');
      const shown = await p2.evaluate(() => [...document.querySelectorAll('[hidden]')].filter((e) => e.getClientRects().length).map((e) => e.id || e.className));
      ok(!shown.length, `hidden, but on screen: ${shown.join(', ')}`);
      // The way back to the newest message, over a message box of any height.
      for (const draft of ['', 'one\ntwo\nthree\nfour\nfive']) {
        await p2.fill('#chat-input', draft);
        const end = await p2.evaluate(() => { const c = document.getElementById('chat-scroll'); return c.scrollTop = c.scrollHeight, c.scrollTop; });
        ok(end > 300, `nothing to scroll: ${end}`);
        await p2.waitForTimeout(1300); // (a resize pins the end for a moment)
        await p2.evaluate(() => { document.getElementById('chat-scroll').scrollTop = 0; });
        const at = await until(() => p2.evaluate(() => {
          const b = document.getElementById('chat-jump');
          const r = b.getBoundingClientRect();
          const on = (y) => document.elementFromPoint(r.x + r.width / 2, y) === b;
          return !b.hidden && { all: on(r.top + 2) && on(r.bottom - 2), h: r.height, bottom: r.bottom, keys: document.getElementById('chat-keys').getBoundingClientRect().top };
        }));
        ok(at && at.all && at.h >= 44 && at.bottom <= at.keys, `"Latest" is covered: ${JSON.stringify(at)}`);
        await p2.click('#chat-jump');
        ok(await until(() => p2.evaluate(() => { const c = document.getElementById('chat-scroll'); return c.scrollHeight - c.scrollTop - c.clientHeight < 2 && document.getElementById('chat-jump').hidden; })), '"Latest" did not go to the end');
      }
    } finally { await p2.close(); }
    await fetch(`${base}/api/session/${S}/${w.index}`, { method: 'DELETE' });
  });

  await check('an unknown conversation id is refused', async () => {
    const r = await fetch(`${base}/api/session/${S}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resume: '$(id)' }) });
    eq(r.status, 404);
  });

  await check('"Open somewhere else": a command for the desk, a link and a code for a phone', async () => {
    const [s, i] = await at();
    await page.evaluate(() => openWindowSheet());
    await page.click('#ht-window >> text=Open somewhere else');
    await page.waitForSelector('#handoff-sheet.open .ht-qr svg');
    await sleep(500);
    await shot('handoff');
    const texts = await page.$$eval('#handoff-sheet code', (c) => c.map((x) => x.textContent));
    ok(texts[0].includes(`attach ${ENGINE === 'tmux' ? '-t ' : ''}${s}:${i}`), texts[0]);
    eq(texts[texts.length - 1], `https://workstation.example.ts.net/?s=${s}&i=${i}`);
    await page.click('#handoff-sheet .ht-copy');
    eq(await page.evaluate(() => navigator.clipboard.readText()), texts[0]);
    // The command works as printed.
    const pty = require('node-pty').spawn(WIN ? 'powershell.exe' : '/bin/sh', [WIN ? '-Command' : '-c', texts[0]], { cols: 100, rows: 30, env, cwd: DIR });
    let out = ''; pty.onData((d) => { out += d; });
    ok(await until(() => /CLAUDE-ARGS/.test(out)), out);
    pty.kill();
    await page.goBack();
  });

  await check('copying with the mouse and keyboard of a computer', async () => {
    await fetch(`${base}/api/session/${S}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'copy', shell: 'plain' }) });
    const w = await until(async () => (await windows()).find((x) => x.name === 'copy'));
    const run = WIN ? 'ping -n 60 127.0.0.1 >nul' : 'sleep 60';
    // [platform, a clipboard that only takes execCommand (http)]
    for (const [platform, http] of [['Win32', false], ['Linux x86_64', true], ['MacIntel', false]]) {
      const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
      await ctx.addInitScript(([p, h]) => {
        Object.defineProperty(navigator, 'platform', { get: () => p });
        if (h) navigator.clipboard.writeText = () => Promise.reject(new Error('http'));
      }, [platform, http]);
      const d = await ctx.newPage();
      try {
        await d.goto(base); await d.waitForFunction(() => typeof openSession === 'function');
        await d.evaluate(([s, i]) => openSession(s, i), [S, w.index]);
        await d.waitForFunction(() => nativeTerm.term && nativeTerm.ws && nativeTerm.ws.readyState === 1);
        await d.evaluate(() => { if (chatActive()) toggleChatView(); });
        await d.click('#terminal-native');
        const row = (re) => d.evaluate((src) => { const t = nativeTerm.term, b = t.buffer.active; for (let y = t.rows - 1; y >= 0; y--) if (new RegExp(src).test(b.getLine(b.viewportY + y).translateToString(true))) return y; return -1; }, re.source);
        const mark = `COPY-${platform.slice(0, 3)}`, stopped = `STOPPED-${platform.slice(0, 3)}`;
        await d.keyboard.type(`echo ${mark}-end; ${run}`.replace(/; /, WIN ? ' & ' : '; '));
        await d.keyboard.press('Enter');
        const line = new RegExp(`^${mark}-end`);
        ok(await until(async () => (await row(line)) >= 0), 'the program runs');
        const select = async (key) => {
          const y = await row(line);
          const at = await d.evaluate((r) => { const t = nativeTerm.term, b = document.querySelector('#terminal-native .xterm-screen').getBoundingClientRect(); return { x: b.left, w: b.width / t.cols, y: b.top + (r + 0.5) * b.height / t.rows }; }, y);
          if (key) await d.keyboard.down(key);
          await d.mouse.move(at.x + 1, at.y); await d.mouse.down(); await d.mouse.move(at.x + at.w * (mark.length + 0.2), at.y, { steps: 5 }); await d.mouse.up();
          if (key) await d.keyboard.up(key);
          return d.evaluate(() => nativeTerm.term.getSelection());
        };
        const clip = () => d.evaluate(() => navigator.clipboard.readText());
        const forget = () => d.evaluate(() => { const t = document.createElement('textarea'); const a = document.activeElement; t.value = 'old'; document.body.append(t); t.select(); document.execCommand('copy'); t.remove(); a.focus(); });
        const sent = () => d.evaluate(() => { const got = window.__sent || (window.__sent = []); if (!window.__spy) { window.__spy = true; nativeTerm.term.onData((x) => got.push(x)); } return got.splice(0).filter((x) => x === '\x03').length; });
        await sent();
        const press = platform === 'MacIntel' ? 'Control+Shift+C' : 'Control+C';
        await forget(); eq(await select(), mark, 'selected');
        // Held for a while: the repeats don't stop the program either.
        const keys = press.split('+'), last = keys.pop().toLowerCase();
        for (const k of keys) await d.keyboard.down(k);
        for (let n = 0; n < 4; n++) await d.keyboard.down(last);
        await d.keyboard.up(last); for (const k of keys) await d.keyboard.up(k);
        eq(await until(async () => (await clip()) === mark), true, `${platform} ${press} copies`);
        eq(await sent(), 0, `${platform}: nothing sent`);
        eq(await d.evaluate(() => nativeTerm.term.hasSelection()), false, 'and lets go of it');
        await forget(); eq(await select(), mark); await d.keyboard.press('Control+Shift+C');
        eq(await until(async () => (await clip()) === mark), true, `${platform} Ctrl+Shift+C copies`);
        await d.keyboard.press('Control+Shift+C'); eq(await sent(), 0, 'without a selection it sends nothing');
        // Over a program that takes the mouse.
        await d.evaluate(() => new Promise((r) => nativeTerm.term.write('\x1b[?1000h\x1b[?1006h', r)));
        eq(await select(platform === 'MacIntel' ? 'Alt' : 'Shift'), mark, `${platform}: over a program with the mouse`);
        await d.evaluate(() => new Promise((r) => nativeTerm.term.write('\x1b[?1000l\x1b[?1006l', r)));
        // On a Mac Ctrl+C always stops, selected or not.
        if (platform !== 'MacIntel') await d.evaluate(() => nativeTerm.term.clearSelection());
        await d.keyboard.press('Control+C'); eq(await sent(), 1, `${platform}: the next Ctrl+C is one`);
        await d.keyboard.type(`echo ${stopped}`); await d.keyboard.press('Enter');
        ok(await until(async () => (await row(new RegExp(`^${stopped}`))) >= 0, 5000), `${platform}: it stopped the program, and typing goes on`);
      } finally { await ctx.close(); }
    }
    await fetch(`${base}/api/session/${S}/${w.index}`, { method: 'DELETE' });
  });

  await check('Settings says which version this is, and from where', async () => {
    const v = await (await fetch(`${base}/api/version`)).json();
    await page.evaluate(() => openAppearanceDrawer());
    await page.waitForSelector('#settings-version:not([hidden])');
    ok((await page.textContent('#settings-version')).startsWith(v.commit ? v.commit.slice(0, 7) : 'unknown'), await page.textContent('#settings-version'));
    await sleep(500);
    await shot('settings-top');
    await page.click('#settings-version');
    await sleep(300);
    await shot('settings-version');
    const facts = await page.$eval('#version-facts', (d) => { const b = d.getBoundingClientRect(); return { text: d.innerText, seen: b.top >= 0 && b.bottom <= innerHeight, wide: d.scrollWidth <= d.clientWidth }; });
    ok(facts.seen && facts.wide, JSON.stringify(facts));
    for (const t of [v.machine, v.folder, String(v.port)]) ok(facts.text.includes(t), `${t} is missing: ${facts.text}`);
    await page.goBack();
    ok(await until(() => page.evaluate(() => !document.querySelector('.sheet.open'))), 'still open');
  });

  await check('the link opens the same terminal on another device', async () => {
    const [s, i] = await at();
    const desk = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await desk.goto(`${base}/?s=${s}&i=${i}`);
    ok(await until(() => desk.evaluate(([a, b]) => currentSession === a && currentIndex === b, [s, i])), 'not opened');
    await desk.close();
  });

  await adminCheck('administrator: asks for the passphrase, says so when it is wrong, then opens', async () => {
    await home();
    await newSheet();
    await page.click('.ht-admin');
    await shot('admin-toggle');
    await page.click('#new-session-tools [data-tool="shell"]');
    await page.waitForSelector('#admin-sheet.open input');
    await page.fill('#admin-sheet input', 'nope nope nope');
    await page.press('#admin-sheet input', 'Enter');
    await page.waitForSelector('#admin-sheet .ht-error:not([hidden])');
    await shot('admin-wrong');
    await page.fill('#admin-sheet input', PASS);
    await page.press('#admin-sheet input', 'Enter');
    ok(await until(async () => (await at())[0] === 'administrator'), 'it did not open');
    ok(await until(() => page.evaluate(() => document.body.classList.contains('win-admin'))), 'not marked');
    await sleep(600);
    await shot('admin-open');
  });

  await adminCheck('administrator: locked from the details sheet, unlocked by opening it', async () => {
    await page.evaluate(() => openWindowSheet());
    await page.click('#ht-window >> text=Lock administrator terminals');
    await home();
    ok(await until(() => page.evaluate(async () => { await refresh(); return lastWindows.some((w) => w.admin && w.locked); })), 'not locked');
    await page.evaluate(() => { const w = lastWindows.find((x) => x.admin); pickWindow(w.session, w.index); });
    await page.waitForSelector('#admin-sheet.open input');
    eq((await at())[0], null, 'opened while locked');
    await page.fill('#admin-sheet input', PASS);
    await page.click('#admin-sheet button[type=submit]');
    ok(await until(async () => (await at())[0] === 'administrator'), 'it did not open');
  });

  await adminCheck('administrator: locked while it is open, unlocked in place or left', async () => {
    const lock = () => page.evaluate(() => fetch('/api/elevated/lock', { method: 'POST' }));
    const live = () => page.evaluate(() => !!nativeTerm.ws && nativeTerm.ws.readyState === 1);
    ok(await until(live), 'not connected before');
    await lock();
    await page.waitForSelector('#admin-sheet.open input');
    await shot('admin-relock');
    await page.fill('#admin-sheet input', PASS);
    await page.press('#admin-sheet input', 'Enter');
    ok(await until(async () => (await at())[0] === 'administrator' && !(await page.$('#admin-sheet.open')) && live()), 'not live again');
    await sleep(800);
    ok(await live(), 'dropped again');
    await lock();
    await page.waitForSelector('#admin-sheet.open input');
    await page.goBack();
    ok(await until(async () => (await at())[0] === null), 'still open');
  });

  await adminCheck('administrator: dismissing the passphrase makes nothing', async () => {
    await fetch(`${base}/api/windows`);
    await page.evaluate(() => fetch('/api/elevated/lock', { method: 'POST' }));
    await home();
    const n = (await windows()).length;
    await newSheet();
    await page.click('.ht-admin');
    await page.click('#new-session-tools [data-tool="shell"]');
    await page.waitForSelector('#admin-sheet.open input');
    await page.tap('#admin-sheet input', { timeout: 2000 }); // in reach, though the New terminal sheet is open below it
    await page.goBack();
    await sleep(500);
    eq((await windows()).length, n);
    eq((await at())[0], null);
  });

  await listChecks({ browser, base, errors });
  await updateChecks({ browser, errors });

  await check('no script errors', async () => eq(errors, []));
  await browser.close();
}

main().catch((e) => { console.error(e); results.push(false); }).finally(async () => {
  if (ENGINE === 'tmux') endTmux(env);
  else spawnSync(process.execPath, [path.join(ROOT, 'bin', 'uptel'), `--ns=${NS}`, `--state-dir=${env.UPTELD_STATE_DIR}`, 'shutdown'], { env, timeout: 10000 });
  for (const k of kids) k.kill();
  await sleep(500);
  await fs.promises.rm(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const bad = results.filter((x) => !x).length;
  console.log(`${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
});
