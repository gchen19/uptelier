#!/usr/bin/env node
// End-to-end checks of the phone chat view (#144) in an emulated iPhone, over
// a link with added latency. Self-contained: its own server (on free ports, or
// from E2E_PORT on; upteld namespace e2e-<pid>), its own windows, a scripted
// fake agent (e2e/fake-agent.js) -- no model, nothing of the user's touched.
//
//   node e2e/chat-e2e.js [--only=name,name] [--delay=150] [--headed]
//                        [--browser=chromium|webkit] [--real-claude] [--engine=tmux]
//                        [--feed=null|none]
//
// --feed: what the server says runs in a window reaches the page without what
// Windows can't tell (null), or not at all, as from an older server (none).
//
// Prints PASS/FAIL per check; screenshots of failures go to E2E_OUT (default
// os.tmpdir()/uptelier-e2e). Exit code 1 if anything failed.

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const playwright = require('playwright');
const { endTmux } = require('../scripts/lib/end-tmux');
const { devices } = playwright;
const proxy = require('./latency-proxy');

const ROOT = path.resolve(__dirname, '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v === undefined ? true : v]; }));
// Three free ports (server, link, model; E2E_PORT names the first). With fixed
// ones, two runs on one computer typed into each other's terminals.
function freePorts() {
  const look = `const net = require('net');
    const free = (p) => new Promise((r) => { const s = net.createServer(); s.on('error', () => r(false)); s.listen(p, '127.0.0.1', () => s.close(() => r(true))); });
    (async () => { for (let i = 0; i < 200; i++) { const p = 20000 + Math.floor(Math.random() * 12000);
      if (await free(p) && await free(p + 10) && await free(p + 20)) { console.log(p); return; } } process.exit(1); })();`;
  return +execFileSync(process.execPath, ['-e', look], { encoding: 'utf8' });
}
const PORT = +process.env.E2E_PORT || freePorts();
const PROXY_PORT = +(process.env.E2E_PROXY_PORT || PORT + 10);
const DELAY = +(args.delay || 150);
const NS = `e2e-${process.pid}`;
// --engine=tmux: the same checks on tmux, on a tmux server of the run's own.
const ENGINE = args.engine || 'native';
const OUT = process.env.E2E_OUT || path.join(os.tmpdir(), 'uptelier-e2e');
// The daemon's token, log and staged copy stay with the run's other files,
// not in ~/.uptelier (a CI runner would collect one log per run).
if (!process.env.UPTELD_STATE_DIR) process.env.UPTELD_STATE_DIR = path.join(OUT, 'upteld');
// On Windows the daemon is normally started outside this process's environment.
process.env.UPTELD_SPAWN = 'detached';
const ONLY = args.only ? String(args.only).split(',') : null;
const BASE = `http://127.0.0.1:${PROXY_PORT}`;
const DIRECT = `http://127.0.0.1:${PORT}`;
const S = 'claude-hub';
const WIN = process.platform === 'win32';
// E2E_SHELL: the windows' shell. zsh where there is one (the suite was written
// against it), else bash (the Linux CI runner has no zsh).
const SHELL = process.env.E2E_SHELL || (WIN ? 'powershell' : (fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash'));
// A command line with one env var set, for the window's shell.
const withEnv = (k, v, cmd) => (WIN ? `$env:${k}='${v}'; ${cmd}` : `${k}=${v} ${cmd}`);
// --real-claude: also run the real `claude` (transcript/bubble mode). Only
// local commands are used -- no prompt is sent to the model.
const REAL = !!args['real-claude'];
// --agents=gemini,copilot: also run those CLIs. Gemini runs in its own home
// (GEMINI_CLI_HOME under OUT, dummy API key: never the user's account).
// Copilot uses the user's login but its sessions go under OUT
// (XDG_STATE_HOME), and only local commands are sent -- no prompts.
// opencode runs in its own folders under OUT, with e2e/fake-model.js for a
// model, so messages, permissions and questions are real ones.
// agy is only started, in an empty home, and closed again: it goes no further
// than its first page without somebody's account and consent.
const AGENTS = args.agents ? String(args.agents).split(',') : [];

const MODEL_PORT = PORT + 20;
const OPENCODE = 'opencode --standalone';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failShot = 0;

async function api(p, opts) {
  const r = await fetch(DIRECT + p, opts);
  const t = await r.text();
  try { return JSON.parse(t); } catch (_) { return t; }
}
async function newWindow(name, tool = 'shell') {
  await api(`/api/session/${S}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool, name }) });
  const wins = await api('/api/windows');
  return wins.filter((w) => w.name === name).sort((a, b) => b.index - a.index)[0].index;
}
const paste = (i, text) => api(`/api/paste/${S}/${i}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, submit: true }) });
const capture = (i) => fetch(`${DIRECT}/api/capture/${S}/${i}`).then((r) => r.text());

async function waitFor(fn, ms = 5000, step = 50) {
  const t0 = Date.now();
  let v;
  while (Date.now() - t0 < ms) { v = await fn(); if (v) return v; await sleep(step); }
  return v;
}

async function startServer() {
  const env = { ...process.env };
  for (const k of ['TMUX', 'TMUX_PANE', 'TERM_PROGRAM', 'UPTELIER_REQUIRE_TS_USER']) delete env[k];
  Object.assign(env, {
    UPTELIER_PORT: String(PORT), UPTELIER_HOST: '127.0.0.1', UPTELIER_ENGINE: ENGINE,
    UPTELIER_UPTELD_NS: NS, UPTELIER_UPTELD_SHELL: SHELL, PUSH_ENABLED: '0', UPTELIER_TMUX_MIRROR: '0', UPTELIER_USAGE: '0',
    // Never share the real servers' window records (#144). The hook
    // settings file goes next to this directory, also inside OUT.
    UPTELIER_AGENT_SESSIONS_DIR: path.join(OUT, 'state', 'agent-sessions'),
    // E2E_SESSION_CWD: start windows elsewhere (a long path wraps the prompt).
    UPTELIER_SESSION_CWD: process.env.E2E_SESSION_CWD || ROOT,
    // Custom agents from this run's own file (never ~/.uptelier/agents.json).
    UPTELIER_AGENTS_FILE: path.join(OUT, 'agents.json'),
    UPLOAD_DIR: path.join(OUT, 'uploads'),
  });
  delete env.UPTELIER_AGENTS;
  if (ENGINE === 'tmux') { env.TMUX_TMPDIR = path.join(OUT, `tmux-${process.pid}`); fs.mkdirSync(env.TMUX_TMPDIR, { recursive: true }); env.SHELL = SHELL; }
  fs.writeFileSync(env.UPTELIER_AGENTS_FILE, JSON.stringify({
    fakerepl: {
      label: 'FakeREPL', cmd: 'node e2e/fake-repl-agent.js', process: '/fake-repl-agent/', prompt: '>', box: 'line', choice: 'enter',
      commands: ['/help  Show the commands', '/pick  Choose one', '/quit  Leave'],
    },
  }));
  // The fake agent has no transcript; only --real-claude maps one.
  if (!REAL && !AGENTS.length) env.UPTELIER_CHAT_TRANSCRIPT = '0';
  if (AGENTS.includes('gemini')) {
    const gh = path.join(OUT, 'gemini-home');
    fs.mkdirSync(path.join(gh, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(gh, '.gemini', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }));
    Object.assign(env, { GEMINI_CLI_HOME: gh, GEMINI_API_KEY: 'e2e-dummy-key-not-real' });
  }
  if (AGENTS.includes('copilot')) env.XDG_STATE_HOME = path.join(OUT, 'xdg-state');
  if (AGENTS.includes('opencode')) {
    const home = path.join(OUT, `opencode-${process.pid}`);
    for (const k of ['DATA', 'CONFIG', 'STATE', 'CACHE']) env[`XDG_${k}_HOME`] = path.join(home, k.toLowerCase());
    fs.mkdirSync(path.join(home, 'config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, 'config', 'opencode', 'opencode.json'), JSON.stringify(require('./fake-model').opencodeConfig(MODEL_PORT)));
    // --standalone: no background service left behind.
    env.UPTELIER_TOOLS = JSON.stringify({ opencode: { label: 'OpenCode', cmd: OPENCODE } });
  }
  const log = fs.openSync(path.join(OUT, 'server.log'), 'w');
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', log, log] });
  // (Something else may answer on a port that was named: ours has ended then.)
  const up = await waitFor(() => srv.exitCode !== null || fetch(DIRECT + '/api/hostname').then((r) => r.ok).catch(() => false), 15000, 200);
  if (up) await sleep(300);
  if (!up || srv.exitCode !== null) throw new Error('server did not start; see ' + path.join(OUT, 'server.log'));
  return srv;
}

// ---- page helpers -----------------------------------------------------------
function helpers(page) {
  const h = {
    async openWindow(name) {
      // The list is a drawer now: closing the open terminal shows it.
      await page.evaluate(() => { if (currentSession !== null) goBack(); else openDrawer(); });
      await sleep(400);
      await page.locator('.window-title', { hasText: new RegExp(`^${name}$`) }).first().click();
      await page.waitForSelector('#chat-view:not([hidden])', { timeout: 15000 });
      await waitFor(() => page.evaluate(() => !!(nativeTerm.ws && nativeTerm.ws.readyState === 1)), 8000);
      await sleep(600);
    },
    val: () => page.inputValue('#chat-input'),
    // What the composer says its text goes to.
    label: () => page.textContent('#chat-mode'),
    target: () => page.evaluate(() => { syncTarget(); return chat.target && chat.target.kind; }),
    pending: () => page.$$eval('#chat-pending .chat-pending', (e) => e.map((x) => x.textContent)),
    async type(s) { await page.click('#chat-input'); await page.keyboard.type(s, { delay: 25 }); },
    key: (k) => page.click(`#chat-keys button[data-ck="${k}"]`),
    // The whole buffer, scrollback included.
    all: () => page.evaluate(() => { const b = nativeTerm.term.buffer.active, L = []; for (let y = 0; y < b.length; y++) L.push(b.getLine(y).translateToString(true)); return L.join('\n'); }),
    screen: () => page.evaluate(() => { const t = nativeTerm.term, b = t.buffer.active, L = []; for (let y = 0; y < t.rows; y++) L.push(b.getLine(b.baseY + y).translateToString(true)); return L.join('\n'); }),
    agentBox: () => page.evaluate(() => { const r = UptelChat.readClaudeInput(nativeTerm.term.buffer.active, nativeTerm.term.rows); return r ? r.text : null; }),
    focused: () => page.evaluate(() => document.activeElement && document.activeElement.id),
    suggestLabels: () => page.$$eval('#chat-suggest:not([hidden]) .chat-suggest-label', (e) => e.map((x) => x.textContent)),
  };
  return h;
}

// The programs of a window, for a failure's report: what a shell that shows
// nothing is busy with. Names and states only, no arguments.
async function programsOf(target) {
  if (ENGINE !== 'native' || WIN || !target) return null;
  let c = null;
  try {
    c = await require('../lib/upteld/client').connect({ ns: NS, autostart: false });
    const win = (await c.ls()).find((v) => v.target === target);
    if (!win) return 'no such window';
    const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,stat=,etime=,comm='], { encoding: 'utf8', timeout: 5000 })
      .split('\n').map((l) => l.trim().split(/\s+/)).filter((f) => f.length > 4);
    const of = (pid) => rows.filter((f) => f[1] === pid).flatMap((f) => [f, ...of(f[0])]);
    return [...rows.filter((f) => f[0] === String(win.pid)), ...of(String(win.pid))].map((f) => f.slice(2).join(' ')).join(', ') || 'ended';
  } catch (e) { return e.message; } finally { if (c) c.close(); }
}

async function check(page, name, ok, detail) {
  const result = { name, ok: !!ok, detail };
  results.push(result);
  if (!ok) {
    failShot++;
    try { await page.screenshot({ path: path.join(OUT, `fail-${failShot}.png`) }); } catch (_) {}
    try {
      const st = await page.evaluate(() => {
        const t = nativeTerm.term, L = [];
        if (t) { const b = t.buffer.active; for (let y = 0; y < t.rows; y++) L.push(b.getLine(b.baseY + y).translateToString(true)); }
        return {
          kind: typeof composerKind === 'function' ? composerKind() : null,
          pane: nativeTerm.pane, target: `${currentSession}:${currentIndex}`,
          buffer: t && t.buffer.active.type, cols: t && t.cols, rows: t && t.rows,
          card: document.getElementById('cc-card').outerHTML.replace(/\s+/g, ' ').slice(0, 1500),
          conn: document.getElementById('chat-view').dataset.conn,
          link: chat.link && { kind: chat.link.kind, sent: chat.link.sent, promptLen: chat.link.promptLen, cols: chat.link.cols, mline: chat.link.marker ? chat.link.marker.line : null, cur: t && [t.buffer.active.baseY + t.buffer.active.cursorY, t.buffer.active.cursorX], wrapped: t && [0, 1, 2, 3].map((k) => { const l = t.buffer.active.getLine(t.buffer.active.baseY + t.buffer.active.cursorY - k); return l ? l.isWrapped : null; }) },
          screen: L.filter((l) => l.trim()).slice(-14),
        };
      });
      st.programs = await programsOf(st.target);
      // Into the log too: on a CI machine the files are out of reach.
      result.seen = JSON.stringify({ kind: st.kind, conn: st.conn, pane: st.pane, programs: st.programs, screen: st.screen.slice(-6) });
      fs.writeFileSync(path.join(OUT, `fail-${failShot}.json`), JSON.stringify({ name, detail, ...st }, null, 1));
    } catch (_) {}
  }
}

// ---- scenarios --------------------------------------------------------------
const scenarios = {};

scenarios.shell = async (page, h, w) => {
  await h.openWindow('e2e-shell');
  await check(page, 'shell: shell composer', await page.evaluate(() => composerKind() === 'shell'));
  await h.type('ech');
  await h.key('tab');
  const comp = await waitFor(async () => /^echo/.test(await h.val()), WIN ? 9000 : 3000); // a fresh PowerShell completes slowly
  await check(page, 'shell: Tab completes', comp, await h.val());
  await check(page, 'shell: keyboard focus kept', (await h.focused()) === 'chat-input');
  await page.keyboard.type(' e2e-ok-1', { delay: 20 });
  await page.keyboard.press('Enter');
  const ran = await waitFor(async () => /\ne2e-ok-1/.test(await capture(w.shell)), 5000);
  await check(page, 'shell: command ran', ran);
  const once = await capture(w.shell);
  await check(page, 'shell: and was typed once', !/e2e-ok-1\S/.test(once) && !/\^[EU]/.test(once), once.slice(-300));
  // A second command while the first still runs: the composer names the
  // program its text would go to; queueing for the shell is its own button.
  await h.type('sleep 3');
  await page.keyboard.press('Enter');
  const busy = await waitFor(async () => /^Input to sleep$/.test(await h.label()), 3000);
  await check(page, 'shell: a running command is named as the target', busy, await h.label());
  await h.type('echo e2e-after-sleep');
  await page.click('#chat-queue-btn');
  const queued = await page.evaluate(() => !!document.querySelector('#chat-pending .chat-queued'));
  await check(page, 'shell: send while busy shows as queued', queued);
  const after = await waitFor(async () => /\ne2e-after-sleep/.test(await capture(w.shell)), 6000);
  await check(page, 'shell: queued command runs after', after);
  // Copy: rendered output is selectable text.
  const sel = await page.evaluate(() => getComputedStyle(document.getElementById('chat-live')).userSelect);
  await check(page, 'shell: output selectable for copy', sel !== 'none', sel);
};

// A table in a message: words stay whole however many columns it has, and what
// is too wide scrolls in its own box, under the held first column.
scenarios.tables = async (page, h) => {
  await h.openWindow('e2e-shell');
  const r = await page.evaluate(async () => {
    const view = document.getElementById('chat-view'), list = document.getElementById('cc-transcript');
    const was = [view.className, list.hidden];
    view.classList.add('cc-mode'); view.classList.remove('cc-screen'); list.hidden = false;
    const text = document.createElement('div');
    text.className = 'cc-text';
    const row = (n, f) => `|${Array.from({ length: n }, (_, i) => f(i)).join('|')}|`;
    const wide = [row(8, (i) => (i ? `Heading ${i}` : 'Board')), row(8, () => '---'), row(8, (i) => (i === 0 ? '`router_1054`' : i === 7 ? 'a note of several words that has to wrap onto more lines than one' : `stopped${i}`))];
    const two = ['| arm | what it has |', '|---|---|', '| `plain` | each signal net with a rank of how hard it will be, and the fullest cuts |'];
    text.innerHTML = UptelClaude.renderMarkdown(`${two.join('\n')}\n\n${wide.join('\n')}`);
    list.append(text);
    const cut = [];
    for (const c of text.querySelectorAll('th, td')) {
      const walk = document.createTreeWalker(c, NodeFilter.SHOW_TEXT);
      for (let n; (n = walk.nextNode());) for (const m of n.data.matchAll(/\S+/g)) {
        const q = document.createRange(); q.setStart(n, m.index); q.setEnd(n, m.index + m[0].length);
        if (new Set([...q.getClientRects()].map((b) => Math.round(b.top))).size > 1) cut.push(m[0]);
      }
    }
    const [a, b] = text.querySelectorAll('.cc-table-wrap');
    const first = b.querySelector('td'), at = () => Math.round(first.getBoundingClientRect().left - b.getBoundingClientRect().left);
    b.scrollLeft = 120;
    await new Promise((f) => requestAnimationFrame(() => requestAnimationFrame(f)));
    const out = { cut, two: a.scrollWidth - a.clientWidth, wide: b.scrollWidth - b.clientWidth, left: b.scrollLeft, held: at(), box: document.getElementById('chat-scroll').scrollWidth - document.getElementById('chat-scroll').clientWidth,
      under: getComputedStyle(first).backgroundColor === getComputedStyle(view).backgroundColor };
    text.remove(); [view.className, list.hidden] = was;
    return out;
  });
  const said = JSON.stringify(r);
  await check(page, 'tables: words are not cut', !r.cut.length, said);
  await check(page, 'tables: two columns fit without scrolling', r.two === 0, said);
  await check(page, 'tables: many columns scroll in their own box', r.wide > 100 && r.left === 120 && r.box <= 0, said);
  await check(page, 'tables: the first column stays, on the colour of the chat', Math.abs(r.held) <= 1 && r.under, said);
};

// A draft typed into a window stays in its app when you switch away; coming
// back must show it again, or the next command is typed after it, unseen.
scenarios.drafts = async (page, h, w) => {
  await h.openWindow('e2e-shell');
  await h.type('echo draft-kept');
  await sleep(600);
  await h.openWindow('e2e-agent2');
  await check(page, 'drafts: not carried into another window', !/draft-kept/.test(await h.val()), await h.val());
  await h.openWindow('e2e-shell');
  const back = await waitFor(async () => (await h.val()) === 'echo draft-kept', 5000);
  await check(page, 'drafts: shell draft shown again on return', back, await h.val());
  await page.click('#chat-input');
  await page.keyboard.press('Enter');
  const ran = await waitFor(async () => /\ndraft-kept/.test(await capture(w.shell)), 5000);
  await check(page, 'drafts: restored draft sends as one command', ran);
};

// Starting an agent from the shell composer switches the view by itself, and
// /exit brings the shell back cleanly: no "Not confirmed yet" left under the
// prompt (the agent exits before it could echo the command).
scenarios.autoswitch = async (page, h, w) => {
  const P = 'autoswitch:';
  await h.openWindow('e2e-shell');
  const tui = () => page.evaluate(() => { const t = window.hbTui && hbTui(); return { kind: t && t.kind, agent: t && t.agent, why: t && t.last && t.last.why, composer: composerKind() }; });
  await waitFor(async () => (await tui()).kind === 'shell', 4000, 200);
  await check(page, `${P} the shell reads as the shell`, (await tui()).kind === 'shell', JSON.stringify(await tui()));
  await clearComposer(page);
  await h.type('node e2e/fake-agent.js');
  await page.keyboard.press('Enter');
  const up = await waitFor(async () => { const t = await tui(); return t.kind === 'agent' && t.composer === 'agent' && t; }, 12000, 200);
  await check(page, `${P} an agent started at the prompt switches the composer`, up, JSON.stringify(await tui()));
  await check(page, `${P} placeholder is the agent's`, (await page.getAttribute('#chat-input', 'placeholder')) !== 'Command · Tab completes');
  // Messages view right away, before the agent has written a transcript.
  const view = () => page.evaluate(() => ({ cc: chatEl('chat-view').classList.contains('cc-mode'), shown: !chatEl('cc-transcript').hidden, empty: chatEl('cc-transcript').dataset.empty || '' }));
  const msgs = await waitFor(async () => { const v = await view(); return v.cc && v.shown && v; }, 4000, 200);
  await check(page, `${P} the messages view opens as soon as the agent appears`, msgs && /ready/.test(msgs.empty), JSON.stringify(await view()));
  await clearComposer(page);
  await h.type('/exit'); await sleep(300); await page.tap('.chat-send');
  const back = await waitFor(async () => { const t = await tui(); return t.kind === 'shell' && t.composer === 'shell' && t; }, 12000, 200);
  await check(page, `${P} /exit brings the shell composer back`, back, JSON.stringify(await tui()) + ' | ' + await tail(h, 4));
  const term = await waitFor(async () => !(await view()).cc, 6000, 200);
  await check(page, `${P} /exit brings the terminal view back`, term, JSON.stringify(await view()));
  await sleep(1500);
  const stale = await page.evaluate(() => [...document.querySelectorAll('#chat-pending .chat-pending')].map((e) => e.textContent));
  await check(page, `${P} the /exit bubble is settled, not left "Not confirmed yet"`, stale.length === 0, JSON.stringify(stale));
};

scenarios.slash = async (page, h, w) => {
  await h.openWindow('e2e-agent');
  await check(page, 'agent: agent composer', await page.evaluate(() => composerKind() === 'agent'));
  await h.type('/mo');
  const listed = await waitFor(async () => (await h.suggestLabels()).includes('/model'), 3000);
  await check(page, 'slash: /mo lists /model', listed, JSON.stringify(await h.suggestLabels()));
  await page.locator('#chat-suggest .chat-suggest-row', { hasText: '/model' }).first().click();
  await check(page, 'slash: tap fills composer', (await h.val()).trim() === '/model', await h.val());
  const inBox = await waitFor(async () => (await h.agentBox()) === '/model', 3000);
  await check(page, 'slash: text reached the agent', inBox, await h.agentBox());
  await page.click('.chat-send');
  const sentState = await waitFor(() => page.evaluate(() => {
    const el = document.querySelector('#chat-pending .chat-pending, .chat-sendstate');
    return el ? el.dataset.state || el.className : '';
  }), 1500);
  await check(page, 'slash: send shows a sending/sent signal', !!sentState, sentState);
  const card = await waitFor(() => page.evaluate(() => { const m = document.getElementById('cc-menu'); return m && !m.hidden && m.offsetParent !== null ? document.getElementById('cc-menu-q').textContent : ''; }), 4000);
  await check(page, 'slash: picker appears as tappable card', card === 'Select model', card);
  const opts = await page.$$eval('#cc-menu-opts button', (b) => b.map((x) => x.innerText.split('\n')[0]));
  await check(page, 'slash: picker options', opts.length === 3, JSON.stringify(opts));
  if (opts.length === 3) {
    await page.click('#cc-menu-opts button[data-n="3"]');
    const set = await waitFor(async () => /Set model to Small model/.test(await h.screen()), 4000);
    await check(page, 'slash: picking an option reaches the agent', set);
    const gone = await waitFor(() => page.evaluate(() => document.getElementById('cc-menu').hidden), 3000);
    await check(page, 'slash: card closes after the pick', gone);
  }
};

// Claude Code writes the effort ("ultracode") into its box's upper rule. That
// is still its box: nothing is "open", and a message goes out.
scenarios.effort = async (page, h) => {
  const P = 'effort:';
  await h.openWindow('e2e-agent2');
  await h.type('/effort ultracode'); await sleep(300); await page.tap('.chat-send');
  await check(page, `${P} the label is in the box's rule`, await waitFor(async () => /─ ultracode ─/.test(await h.screen()), 4000), await tail(h, 4));
  await sleep(3500); // longer than the page waits for a box that is gone
  const st = await page.evaluate(() => ({ box: agentBoxVisible(), pad: !document.getElementById('agent-elsewhere').hidden }));
  await check(page, `${P} the box is still seen, and no keys are offered instead`, st.box && !st.pad, JSON.stringify(st));
  await h.type('labelled box message'); await sleep(300); await page.tap('.chat-send');
  await check(page, `${P} a message is sent`, await waitFor(async () => /❯ labelled box message[\s\S]*(?:Working|esc to interrupt)/.test(await h.screen()), 4000), await tail(h, 6));
  await waitFor(async () => !/esc to interrupt/.test(await h.screen()), 6000);
  await h.type('/effort'); await sleep(300); await page.tap('.chat-send');
  await waitFor(async () => !/ultracode ─/.test(await h.screen()), 4000);
};

// A draft with more rows than the agent's box may have: its prompt row is out of
// view ("─── ↑ N more ───"), and it is sent all the same, whole and once.
scenarios.longdraft = async (page, h) => {
  const P = 'longdraft:';
  await h.openWindow('e2e-agent2');
  await clearComposer(page); await sleep(400);
  const words = (n) => Array.from({ length: n }, (_, i) => `word${String(i).padStart(3, '0')}`).join(' ');
  const sent = async (text) => { const want = ('❯' + text).replace(/\s/g, ''); return waitFor(async () => (await h.screen()).replace(/\s/g, '').includes(want), 6000); };
  const idle = async () => { await waitFor(async () => /esc to interrupt/.test(await h.screen()), 3000); return waitFor(async () => !/esc to interrupt/.test(await h.screen()), 6000); };
  let text = words(60); // more than 500 is pasted on Send
  await setText(page, text);
  await check(page, `${P} the box is scrolled`, await waitFor(async () => /↑ \d+ more ─/.test(await h.screen()), 4000), await tail(h, 6));
  await sleep(1200);
  await check(page, `${P} it still counts as the input box`, await page.evaluate(() => agentBoxVisible() && document.getElementById('agent-elsewhere').hidden));
  await check(page, `${P} the composer keeps all of it`, (await h.val()) === text, await h.val());
  await sendIt(page);
  await check(page, `${P} it is sent whole`, await sent(text) && (await h.val()) === '', await tail(h, 8));
  await idle();
  text = words(90) + ' end';
  await setText(page, text); await sleep(400);
  await page.evaluate(() => { const n = document.getElementById('chat-input'); n.setSelectionRange(100, 100); });
  await h.key('left').catch(() => {});
  await check(page, `${P} an arrow key moves the caret in it`, await page.evaluate(() => document.getElementById('chat-input').selectionStart) === 99);
  await check(page, `${P} a very long one waits for Send`, (await h.agentBox()) === '', JSON.stringify(await h.agentBox()));
  await sendIt(page);
  await check(page, `${P} ... and goes then`, await waitFor(async () => /word089 end/.test((await h.screen()).replace(/\s+/g, ' ')), 6000), await tail(h, 8));
  await idle();
};

// A long draft typed at the desk is in the agent's box, only its end in view.
// A message written here replaces it: never joined to it, however slow the link.
scenarios.leftdraft = async (page, h) => {
  const P = 'leftdraft:';
  await h.openWindow('e2e-agent2');
  await clearComposer(page); await sleep(300);
  const left = Array.from({ length: 130 }, (_, i) => `left${String(i).padStart(3, '0')}`).join(' ');
  const idle = async () => { await waitFor(async () => /esc to interrupt/.test(await h.screen()), 3000); return waitFor(async () => !/esc to interrupt/.test(await h.screen()), 6000); };
  const said = (q) => waitFor(async () => new RegExp(`❯ ${q}\\s*\\n`).test((await h.screen()).replace(/[ ]+$/gm, '')) && /esc to interrupt/.test(await h.screen()), 9000);
  for (const key of ['', 'up']) {
    await page.focus('#chat-input'); // (or the draft would be taken over)
    await page.evaluate((t) => ntSend(t), left);
    await waitFor(async () => /↑ \d+ more ─/.test(await h.screen()), 4000); await sleep(600);
    if (key) { await h.key(key); await sleep(300); }
    const q = key ? 'after a key' : 'new question';
    await setText(page, q); await sleep(300); await sendIt(page);
    const ok = await said(q);
    await check(page, `${P} only the new message is sent${key ? ', also after ' + key : ''}`, ok && !/left\d+ ?after|left\d+ ?new/.test(await h.screen()), await tail(h, 6));
    await idle();
  }
  // Something opens while it is being cleared: the message comes back.
  await page.focus('#chat-input');
  await page.evaluate((t) => ntSend(t), 'left behind'); await waitFor(async () => (await h.agentBox()) === 'left behind', 4000);
  await page.evaluate(() => { window.__real = agentRead; let n = 0; agentRead = () => (n++ < 6 ? window.__real() : null); });
  await page.evaluate(() => deliver('not into a dialog', syncTarget()));
  await page.evaluate(() => { agentRead = window.__real; });
  await check(page, `${P} not sent into what opened meanwhile, and given back`, (await h.val()) === 'not into a dialog' && !/not into a dialog/.test(await h.screen()), await h.val());
  await clearComposer(page); await sleep(300);
  await page.evaluate(() => ntSend('\x7f'.repeat(60))); await sleep(500);
};

// Text pasted while something is open over the agent's box must not answer it.
scenarios.pastedialog = async (page, h) => {
  const P = 'pastedialog:';
  await h.openWindow('e2e-agent2');
  await clearComposer(page);
  await setText(page, 'abc');
  await waitFor(async () => (await h.agentBox()) === 'abc', 4000);
  await page.evaluate(() => { const r = agentRead; window.__real = r; agentRead = () => null; }); // covered, its draft kept
  await setText(page, 'abc 2 files'); await sleep(700);
  await page.evaluate(() => { agentRead = window.__real; });
  await check(page, `${P} nothing was typed while it was covered`, (await h.agentBox()) === 'abc', JSON.stringify(await h.agentBox()));
  await page.evaluate(() => scheduleChatRender());
  await check(page, `${P} the rest follows once the box is back`, await waitFor(async () => (await h.agentBox()) === 'abc 2 files', 4000), JSON.stringify(await h.agentBox()));
  // Closed with Esc from the key strip: what was typed meanwhile still follows.
  await page.evaluate(() => { agentRead = () => null; });
  await setText(page, 'abc 2 files more'); await sleep(200);
  await page.evaluate(() => { wsType = ((real) => (d) => (d === '\x1b' ? true : real(d)))(wsType); }); // (the dialog takes the Esc)
  await h.key('esc'); await sleep(300);
  await page.evaluate(() => { agentRead = window.__real; scheduleChatRender(); });
  await check(page, `${P} also after Esc in the key strip`, await waitFor(async () => (await h.agentBox()) === 'abc 2 files more', 4000) && (await h.val()) === 'abc 2 files more', JSON.stringify([await h.agentBox(), await h.val()]));
  // Added to a draft taken over from the desk: it is a draft of ours then.
  await page.evaluate(() => { chat.link.adopted = true; agentRead = () => null; });
  await setText(page, 'abc 2 files more, mine');
  await check(page, `${P} a draft added to is no mere copy`, await page.evaluate(() => { const a = chat.link.adopted; agentRead = window.__real; return a === false; }));
  await page.evaluate(() => { chat.link = null; }); // refused once: the link is gone, the draft still in its box
  await setText(page, 'abc new\nsecond line'); await sendIt(page);
  const ok = await waitFor(async () => /❯ abc new\s*\n\s*second line/.test(await h.screen()), 6000);
  await check(page, `${P} a pasted message replaces the draft left in the box`, ok, await tail(h, 8));
  await waitFor(async () => /esc to interrupt/.test(await h.screen()), 3000); // (done, it rings: not in the next scenario)
  await waitFor(async () => !/esc to interrupt/.test(await h.screen()), 6000); await sleep(500);
};

// Selected text is there until it is copied, whatever is drawn meanwhile.
scenarios.selecting = async (page, h, w) => {
  const P = 'selecting:';
  await h.openWindow('e2e-shell');
  await settledShell(page, h);
  await setText(page, "for i in $(seq 1 24); do echo tick-$i; sleep 0.25; done"); await sendIt(page);
  await waitFor(async () => /tick-3\b/.test(await h.screen()), 5000);
  const select = () => page.evaluate(() => {
    const l = [...document.querySelectorAll('#chat-live .chat-line')].find((x) => /^tick-\d/.test(x.textContent));
    getSelection().selectAllChildren(l); return String(getSelection());
  });
  const now = () => page.evaluate(() => String(getSelection()));
  const picked = await select();
  await sleep(1500);
  await check(page, `${P} it outlives new output`, picked && (await now()) === picked, `${picked} -> ${await now()}`);
  await page.evaluate(() => getSelection().removeAllRanges());
  await check(page, `${P} the page catches up once let go`, await waitFor(() => page.evaluate(() => /tick-24/.test(document.getElementById('chat-scroll').textContent)), 9000));
  // Across the scrolled-off part and the screen, then another window.
  await settledShell(page, h);
  await setText(page, 'seq 1 150; echo tick-end'); await sendIt(page);
  await waitFor(async () => /\ntick-end/.test(await h.screen()), 5000); await sleep(700);
  const across = await page.evaluate(() => {
    const a = document.querySelector('#chat-history .chat-line:last-child') || document.querySelector('#chat-older'), b = document.querySelector('#chat-live .chat-line');
    if (!a || !a.firstChild || !b) return null;
    getSelection().setBaseAndExtent(a.firstChild, 0, b, b.childNodes.length); return chatHeld();
  });
  if (ENGINE === 'native') await check(page, `${P} a selection across both parts`, across === true, String(across));
  await h.openWindow('e2e-agent2');
  await check(page, `${P} another window is drawn`, await waitFor(() => page.evaluate(() => !chatHeld() && document.getElementById('chat-scroll').textContent.trim() !== ''), 3000));
  await h.openWindow('e2e-shell'); await sleep(500);
  // A new theme, or a new connection, while text is selected.
  const lines = () => page.evaluate(() => document.querySelectorAll('#chat-history .chat-line, #chat-live .chat-line').length);
  const n0 = await lines();
  await page.evaluate(() => { const l = [...document.querySelectorAll('#chat-live .chat-line')].find((x) => /^tick-end/.test(x.textContent)); getSelection().selectAllChildren(l); applyChatTheme(nativeTerm.term.options.theme); });
  await sleep(500);
  await check(page, `${P} a theme change leaves the lines and the selection`, (await lines()) === n0 && /^tick-/.test(await now()), `${n0} -> ${await lines()}, ${await now()}`);
  await page.evaluate(() => getSelection().removeAllRanges());
  // In the messages: let go, the view is at its end again; and what is selected
  // there does not hold up the Screen view.
  await h.openWindow('e2e-agent2');
  const msgs = await page.evaluate(async () => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const real = setCcMode; real(true); setCcMode = () => {}; // (this agent has no transcript: the page would leave them)
    chat.stick = true;
    const tr = document.getElementById('cc-transcript'), sc = document.getElementById('chat-scroll');
    const box = document.createElement('div'); tr.append(box);
    const add = (n) => { for (let i = 0; i < n; i++) { const p = document.createElement('p'); p.textContent = 'message ' + i; box.append(p); } };
    const gap = () => Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight);
    add(60); await wait(200);
    getSelection().selectAllChildren(box.lastChild); await wait(50);
    add(10); await wait(200);
    const held = gap();
    getSelection().removeAllRanges(); await wait(300);
    const after = gap();
    getSelection().selectAllChildren(box.lastChild); await wait(50);
    setScreenView(true); await wait(50);
    const out = { cc: ccMode(), held, after, screenHeld: chatHeld() };
    setScreenView(false); box.remove(); setCcMode = real; return out;
  });
  await check(page, `${P} the messages stay while held, and are at their end after`, msgs.cc && msgs.held > 50 && msgs.after < 3, JSON.stringify(msgs));
  await check(page, `${P} the Screen view is not held by what was selected in them`, msgs.screenHeld === false);
  await h.openWindow('e2e-shell');
  // The Screen view that opened by itself stays while text in it is selected.
  const hands = await page.evaluate(() => { chat.touching = true; const a = chatHandsOn(); chat.touching = false; return [a, chatHandsOn()]; });
  await check(page, `${P} hands on, hands off`, hands[0] === true && hands[1] === false, JSON.stringify(hands));
};

// A sheet with a text box: the tap that ends a paste does not close it.
scenarios.sheettaps = async (page, h) => {
  const P = 'sheettaps:';
  await h.openWindow('e2e-shell');
  const open = () => page.evaluate(() => document.getElementById('input-modal').classList.contains('open'));
  const ask = async () => { await page.evaluate(() => { window.__ans = undefined; inputDialog({ title: 'T', message: 'm' }).then((v) => { window.__ans = v; }); }); await sleep(300); };
  const beside = async () => { const top = await page.evaluate(() => document.querySelector('#input-modal .sheet-card').getBoundingClientRect().top); await page.touchscreen.tap(190, top / 2); await sleep(300); };
  await ask();
  await page.tap('#input-modal-input'); await page.keyboard.insertText('pasted text');
  await beside();
  await check(page, `${P} the first tap beside the card keeps the sheet and the text`, (await open()) && (await page.inputValue('#input-modal-input')) === 'pasted text');
  await beside();
  await check(page, `${P} the next one closes it`, !(await open()));
  await ask();
  await beside();
  await check(page, `${P} one tap closes a sheet nothing was typed in`, !(await open()));
  await ask();
  await page.tap('#input-modal-input'); await page.keyboard.insertText('x'); await page.keyboard.press('Enter'); await sleep(300);
  await ask(); await beside();
  await check(page, `${P} ... also when something was typed in it the last time`, !(await open()));
  // Selecting with a mouse, let go beside the card.
  await ask();
  const b = await page.locator('#input-modal-input').boundingBox();
  await page.mouse.move(b.x + 20, b.y + b.height / 2); await page.mouse.down(); await page.mouse.move(b.x + 60, 40, { steps: 4 }); await page.mouse.up();
  await sleep(200);
  await check(page, `${P} a drag that ends beside the card keeps it`, await open());
  await page.keyboard.press('Escape'); await sleep(200);
  // Opened under a finger: letting go is no tap on it.
  const cdp = await page.context().newCDPSession(page).catch(() => null); // Chromium only
  if (cdp) {
    const touch = (type) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: 190, y: 60 }] });
    await touch('touchStart'); await sleep(100); await ask(); await touch('touchEnd'); await sleep(300);
    await check(page, `${P} the release of the press that opened it does not close it`, await open());
    await page.evaluate(() => { const c = document.querySelector('#input-modal [data-input="cancel"], #input-modal .btn-close'); if (c) c.click(); });
  }
};

// Hold on the terminal to copy: the overlay opens under the finger.
scenarios.grabhold = async (page, h) => {
  const P = 'grabhold:';
  const cdp = await page.context().newCDPSession(page).catch(() => null); // Chromium only
  if (!cdp) return;
  await h.openWindow('e2e-shell');
  await settledShell(page, h);
  await setText(page, 'seq 1 200'); await sendIt(page);
  await waitFor(async () => /\n200\b/.test(await h.screen()), 5000);
  await page.evaluate(() => { if (chatActive()) toggleChatView(); }); await sleep(600);
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x, y }] });
  const st = () => page.evaluate(() => ({ open: !document.getElementById('grab-overlay').hidden, sel: document.querySelectorAll('.grab-line.sel').length, lines: grabLines.length, send: document.getElementById('grab-send-modal').classList.contains('open'), at: nativeTerm.term.buffer.active.viewportY, copy: inCopyMode, focus: document.activeElement.className }));
  const was = await st();
  await touch('touchStart', 200, 300); await sleep(900);
  for (let i = 1; i <= 9; i++) { await touch('touchMove', 200, 300 + i * 20); await sleep(20); }
  await touch('touchEnd'); await sleep(500);
  let r = await st();
  await check(page, `${P} a hold opens it, and letting go picks nothing`, r.open && r.lines > 20 && !r.sel && !r.send, JSON.stringify(r));
  await check(page, `${P} a drag does not scroll the terminal under it`, r.at === was.at && !r.copy, JSON.stringify([was, r]));
  await check(page, `${P} the terminal under it has no focus`, !/xterm/.test(r.focus), r.focus);
  await page.evaluate(() => closeGrab()); await sleep(300);
  await touch('touchStart', 60, 300);
  for (let i = 1; i <= 14; i++) { await touch('touchMove', 60 + i * 15, 300); await sleep(50); }
  await touch('touchEnd'); await sleep(200);
  await check(page, `${P} a slow sideways swipe is no hold`, !(await st()).open);
  await touch('touchStart', 200, 300); await sleep(150); await touch('touchCancel'); await sleep(700);
  await check(page, `${P} nor is a touch the system took over`, !(await st()).open);
  // Into the message box.
  await page.evaluate(() => { if (!chatActive()) toggleChatView(); }); await sleep(500);
  await h.openWindow('e2e-agent2'); await clearComposer(page);
  await setText(page, 'look:'); await sleep(300);
  await page.evaluate(() => openGrab()); await sleep(500);
  await page.evaluate(() => grabSendTo({ session: currentSession, index: currentIndex }, 'GRABBED A\nGRABBED B', false)); await sleep(500);
  await check(page, `${P} text sent to the open window joins the message`, (await h.val()) === 'look: GRABBED A\nGRABBED B' && !(await st()).open, await h.val());
  await sendIt(page);
  await check(page, `${P} ... and is sent with it`, await waitFor(async () => /look: GRABBED A\s*\n\s*GRABBED B/.test(await h.screen()), 6000), await tail(h, 6));
  // (An agent that finishes in another window would disturb the next scenario.)
  await waitFor(async () => /esc to interrupt/.test(await h.screen()), 3000);
  await waitFor(async () => !/esc to interrupt/.test(await h.screen()), 6000);
};

scenarios.working = async (page, h, w) => {
  await h.openWindow('e2e-agent');
  await h.type('hello there');
  await page.keyboard.press('Enter');
  const status = await waitFor(() => page.evaluate(() => { const s = document.querySelector('.agent-status'); return s && !s.hidden ? s.textContent : ''; }), 4000);
  await check(page, 'working: status shows while the agent works', /work/i.test(status), status);
  const stop = await page.$('.agent-status button[data-act="stop"]');
  await check(page, 'working: a Stop control is offered', !!stop);
  await sleep(1300);
  const t2 = await page.evaluate(() => (document.querySelector('.agent-status') || {}).textContent || '');
  await check(page, 'working: elapsed time ticks', /\d+s/.test(t2), t2);
  const done = await waitFor(() => page.evaluate(() => { const s = document.querySelector('.agent-status'); return !s || s.hidden || /done|your turn/i.test(s.textContent); }), 8000);
  await check(page, 'working: status ends when the agent is done', done);
  // Stop: start again and interrupt.
  await h.type('second task');
  await page.keyboard.press('Enter');
  await waitFor(() => page.$('.agent-status button[data-act="stop"]'), 4000);
  const btn = await page.$('.agent-status button[data-act="stop"]');
  if (btn) await btn.click();
  const intr = await waitFor(async () => /Interrupted/.test(await h.screen()), 4000);
  await check(page, 'working: Stop interrupts the agent', intr);
};

// Tick boxes: more than one, a text of one's own, and the button that sends.
// Three ways an agent does it (fake-agent.js: "boxes"). Quick taps on purpose.
async function boxesOn(page, h) {
  const card = () => page.evaluate(() => ({
    on: !document.getElementById('cc-menu').hidden,
    boxes: [...document.querySelectorAll('#cc-menu-opts [role=checkbox]')].map((b) => (b.getAttribute('aria-checked') === 'true' ? '+' : '-') + b.querySelector('.cc-opt-label').textContent),
    send: document.getElementById('cc-menu-send').hidden ? '' : document.getElementById('cc-menu-send').textContent,
    more: !document.getElementById('cc-menu-more').hidden,
  }));
  const tap = (n) => page.tap(`#cc-menu-opts button[data-n="${n}"]`);
  const open = async (what) => {
    await waitFor(async () => (await h.agentBox()) !== null, 9000);
    await setText(page, what); await sleep(200); await sendIt(page);
    return waitFor(async () => (await card()).boxes.length && card(), 9000);
  };
  const built = async (re) => waitFor(async () => re.test(await h.screen()), 9000);
  for (const kind of ['', ' scroll', ' space']) {
    const name = `ask: tick boxes${kind && ` (${kind.trim()})`}`;
    let c = await open(`boxes${kind}`);
    if (kind === ' scroll') {
      await check(page, `${name}: three of the list, and a button for more`, c && c.boxes.length === 3 && c.more && !!c.send, JSON.stringify(c));
      await page.tap('#cc-menu-more');
      c = await waitFor(async () => { const x = await card(); return !x.more && x; }, 9000) || await card();
    }
    await check(page, `${name}: the options, and Submit`, c && c.boxes.join() === '-Bracket,-Lid,-Base plate,-Gasket,-Type something else' && c.send === (kind === ' scroll' ? 'Done' : 'Submit') && !c.more, JSON.stringify(c));
    if (!kind) { // the keyboard is up
      const was = page.viewportSize();
      await page.setViewportSize({ width: was.width, height: 340 }); await sleep(700);
      const at = await page.evaluate(() => {
        const opts = document.getElementById('cc-menu-opts');
        const seen = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight; };
        return { q: seen('cc-menu-q'), send: seen('cc-menu-send'), input: seen('chat-input'), scrolls: opts.scrollHeight > opts.clientHeight };
      });
      await check(page, `${name}: with little room the options scroll, the rest stays`, at.q && at.send && at.input && at.scrolls, JSON.stringify(at));
      await page.setViewportSize(was); await sleep(500);
    }
    await tap(1); await tap(3); await tap(4); await tap(3);
    const ticked = await waitFor(async () => (await card()).boxes.slice(0, 4).join() === '+Bracket,-Lid,-Base plate,+Gasket', 9000);
    await check(page, `${name}: taps tick and untick`, ticked, JSON.stringify(await card()) + await h.screen());
    await tap(2);
    await page.tap('#cc-menu-send'); // right behind the tick
    await check(page, `${name}: Submit sends what is ticked`, await built(/Building: Bracket, Lid, Gasket\b/), (await h.screen()).slice(-400));
    await open(`boxes${kind}`);
    if (kind === ' scroll') { await page.tap('#cc-menu-more'); await waitFor(async () => !(await card()).more, 9000); }
    await tap(1);
    await tap(5);
    await waitFor(() => page.evaluate(() => /own answer/.test(document.getElementById('chat-input').placeholder)), 9000);
    if (!kind) { // the keyboard comes up for it
      const was = page.viewportSize();
      await page.setViewportSize({ width: was.width, height: 340 });
      const seen = await waitFor(() => page.evaluate(() => {
        const row = document.querySelector('#cc-menu-opts [data-n="5"]');
        if (!row) return false;
        const r = row.getBoundingClientRect(), v = document.getElementById('cc-menu-opts').getBoundingClientRect();
        return v.height < 200 && r.bottom <= v.bottom + 1 && r.bottom > v.top;
      }), 9000);
      await sleep(600);
      await check(page, `${name}: the row being typed on is in view`, seen);
      await page.setViewportSize(was); await sleep(500);
    }
    await setText(page, 'glue and tape'); await sendIt(page);
    // (The message box empties once the agent's screen has settled.)
    const own = await waitFor(async () => (await card()).boxes[4] === '+glue and tape' && (await h.val()) === '', 9000);
    await check(page, `${name}: an answer of one's own`, own, JSON.stringify([await card(), await h.val()]));
    await page.tap('#cc-menu-send');
    await check(page, `${name}: ... is sent with the rest`, await built(/Building: Bracket, glue and tape/), (await h.screen()).slice(-400));
  }
}

scenarios.ask = async (page, h, w) => {
  await h.openWindow('e2e-agent');
  await h.type('please ask me first');
  await page.keyboard.press('Enter');
  const q = await waitFor(() => page.evaluate(() => { const m = document.getElementById('cc-menu'); return m && !m.hidden && m.offsetParent !== null ? document.getElementById('cc-menu-q').textContent : ''; }), 5000);
  await check(page, 'ask: question card appears', /proceed/i.test(q), q);
  const attn = await page.evaluate(() => document.getElementById('chat-view').classList.contains('agent-asking'));
  await check(page, 'ask: view marked as waiting for you', attn);
  await page.click('#cc-menu-opts button[data-n="1"]');
  const resumed = await waitFor(async () => /approved/.test(await h.screen()), 4000);
  await check(page, 'ask: answer reaches the agent', resumed);
  // (Not an earlier turn's "Done.": typing while it works is dropped.)
  await waitFor(async () => /\(approved\)[\s\S]*Done\./.test(await h.screen()), 6000);

  await boxesOn(page, h);

  // A question left open. A tap on it over another terminal would answer that one.
  const card = () => page.evaluate(() => { const m = document.getElementById('cc-menu'); return !m.hidden && m.textContent.trim(); });
  await h.type('ask me once more');
  await page.keyboard.press('Enter');
  await waitFor(card, 5000);
  await h.openWindow('e2e-agent2');
  await waitFor(async () => (await h.agentBox()) !== null, 4000);
  await sleep(500);
  await check(page, 'ask: an open question does not follow to another terminal', !(await card()), await card());
  await h.openWindow('e2e-agent');
  // (By key: without its box this stand-in, a "node", is not known as an agent.)
  await page.evaluate(() => ntSend('1'));
  await waitFor(async () => /once more[\s\S]*\(approved\)[\s\S]*Done\./.test(await h.screen()), 8000);
};

// Claude writes the session's name into its box's upper rule; on a phone a long
// one takes all of that. It is still its box: no "something is open".
scenarios.named = async (page, h) => {
  const P = 'named:';
  await h.openWindow('e2e-agent2');
  await setText(page, '/effort (Night) AmpBoard capacitor-rule check of all sheets'); await sleep(300); await sendIt(page);
  await check(page, `${P} the name fills the rule`, await waitFor(async () => /^ \(Night\) AmpBoard .*… ─\s*$/m.test(await h.screen()), 5000), await tail(h, 4));
  await sleep(1200); // (as long as it takes to say that something is open)
  const st = await page.evaluate(() => ({ pad: !document.getElementById('agent-elsewhere').hidden, box: !!agentRead(), ph: document.getElementById('chat-input').placeholder }));
  await check(page, `${P} the box is seen, no keys are offered`, !st.pad && st.box && /^Message/.test(st.ph), JSON.stringify(st));
  await setText(page, 'hello under a name'); await sleep(300); await sendIt(page);
  await check(page, `${P} a message is sent`, await waitFor(async () => /❯ hello under a name[\s\S]*Done\./.test(await h.screen()), 9000), await tail(h, 8));
};

// A question longer than the screen shows one option at a time, and one that
// comes while a message is being written waits for that text to be gone.
scenarios.question = async (page, h) => {
  const P = 'question:';
  const card = () => page.evaluate(() => ({
    on: !document.getElementById('cc-menu').hidden, q: document.getElementById('cc-menu-q').textContent,
    opts: [...document.querySelectorAll('#cc-menu-opts [data-n]')].map((b) => +b.dataset.n), more: !document.getElementById('cc-menu-more').hidden,
    pad: !document.getElementById('agent-elsewhere').hidden, ph: document.getElementById('chat-input').placeholder,
  }));
  const said = (re) => waitFor(async () => re.test((await h.screen()).replace(/\s+/g, '')), 9000); // (a word may be cut by the edge)
  const free = () => waitFor(async () => (await h.agentBox()) === '', 9000);
  const open = async (what) => { await free(); await setText(page, what); await sleep(250); await sendIt(page); return waitFor(async () => { const c = await card(); return c.on && c; }, 9000); };
  await h.openWindow('e2e-agent2');
  let c = await open('long');
  await check(page, `${P} one option in view is a card`, c && c.opts.join() === '1' && c.more && !c.pad, JSON.stringify(c || await card()));
  await check(page, `${P} with all of the question`, c && c.q === 'The parts list names two suppliers for the clamp, and only one of them has it in stock this week. Which one should I order from?', c && c.q);
  await page.tap('#cc-menu-more');
  c = await waitFor(async () => { const x = await card(); return !x.more && x; }, 12000) || await card();
  await check(page, `${P} the rest is fetched`, c.opts.join() === '1,2,3,4,5', JSON.stringify(c));
  await page.tap('#cc-menu-opts [data-n="2"]');
  await check(page, `${P} the second option`, await said(/Supplier:Orderfromthesecondsupplier,atthehigherprice/), await tail(h, 6));
  await open('long');
  await setText(page, 'the one in Rotterdam'); await sendIt(page);
  // (The row for it is out of sight, and Claude's transcript is not there to tell of it.)
  await check(page, `${P} an answer without a row for it is kept`, await waitFor(async () => /option/i.test((await card()).ph) && (await h.val()) === 'the one in Rotterdam', 3000), JSON.stringify([await card(), await h.val()]));
  if ((await card()).more) { await page.tap('#cc-menu-more'); await waitFor(async () => !(await card()).more, 12000); }
  await waitFor(async () => (await card()).opts.length === 5, 3000);
  await sleep(1100); await sendIt(page); await sleep(150); await sendIt(page); // (twice: it goes once)
  await check(page, `${P} an answer in one's own words, without picking its row`, await said(/Supplier:"theoneinRotterdam"/), await tail(h, 6));
  await waitFor(async () => (await h.val()) === '', 5000); await sleep(1500);
  await check(page, `${P} ... once`, !/❯ the one/.test(await h.screen()), await tail(h, 6));
  // Off the row for one's own, a number picks again.
  await open('long'); await page.tap('#cc-menu-more'); await waitFor(async () => !(await card()).more, 12000);
  await page.tap('#cc-menu-opts [data-n="5"]'); await sleep(600); await page.tap('#cc-menu-opts [data-n="3"]');
  await check(page, `${P} another option after that row was picked`, await said(/Supplier:Ordernothingfornow/), await tail(h, 6));
  // It comes while something is being written.
  await free(); await setText(page, 'long later'); await sleep(250); await sendIt(page); await sleep(700);
  await setText(page, 'a note for later');
  c = await waitFor(async () => { const x = await card(); return x.on && x; }, 9000);
  await check(page, `${P} it is shown though Claude holds it back`, c && !c.pad && (await said(/Sendorclearyourmessage/)), JSON.stringify(c || await card()));
  await page.tap('#cc-menu-opts [data-n="1"]');
  await check(page, `${P} ... and can be answered`, await said(/Supplier:Orderfromthefirstsupplierandwait/), await tail(h, 6));
  await free();
  await check(page, `${P} ... the text stays`, (await h.val()) === 'a note for later' && !/❯ a note/.test(await h.screen()), await h.val());
  await setText(page, ''); await sleep(400);
};

// What Claude runs in the background: a button by the message box, and its own
// dialog as rows.
scenarios.tasks = async (page, h) => {
  const P = 'tasks:';
  const st = () => page.evaluate(() => {
    const e = document.getElementById('cc-tasks'), b = document.getElementById('chat-tasks-btn'), s = document.getElementById('chat-scroll');
    return { on: !e.hidden && e.offsetHeight > 0, title: e.querySelector('.tk-title').textContent, rows: [...e.querySelectorAll('.tk-label')].map((x) => x.textContent), text: e.innerText.replace(/\s+/g, ' '),
      chip: b.hidden ? '' : b.textContent, pad: !document.getElementById('agent-elsewhere').hidden, messages: s.offsetHeight, input: document.getElementById('chat-input').getBoundingClientRect().bottom <= innerHeight };
  });
  const until = (ok, ms = 9000) => waitFor(async () => { const s = await st(); return ok(s) && s; }, ms);
  const say = async (t) => { await waitFor(async () => (await h.agentBox()) === '', 9000); await setText(page, t); await sleep(250); await sendIt(page); };
  await h.openWindow('e2e-agent2');
  await say('jobs');
  let s = await until((x) => x.chip);
  await check(page, `${P} a button says how many`, s && s.chip === '3 in background', JSON.stringify(s || await st()));
  await setText(page, 'half a message'); await sleep(500);
  await page.tap('#chat-tasks-btn');
  s = await until((x) => x.on && x.rows.length);
  await check(page, `${P} the list, with the messages and the message box in view`, s && s.rows.join() === 'npm run watch,sleep 900,tail -f a.log' && !s.pad && s.messages > 60 && s.input, JSON.stringify(s || await st()));
  await check(page, `${P} what was being written stays`, (await h.val()) === 'half a message', await h.val());
  await page.locator('.tk-open', { hasText: 'tail -f' }).tap();
  s = await until((x) => /Follow the log/.test(x.title));
  await check(page, `${P} one of them`, s && /Runtime 7s/.test(s.text) && /line one/.test(s.text), JSON.stringify(s || await st()));
  await page.tap('.tk-back');
  await until((x) => x.rows.length === 3);
  const stop = page.locator('.tk-row', { hasText: 'sleep 900' }).locator('.tk-stop');
  await stop.tap(); await sleep(700);
  await check(page, `${P} Stop asks first`, (await st()).rows.length === 3 && /Stop it\?/.test((await st()).text), JSON.stringify(await st()));
  await stop.tap();
  s = await until((x) => x.rows.length === 2);
  await check(page, `${P} ... and stops that one`, s && s.rows.join() === 'npm run watch,tail -f a.log', JSON.stringify(s || await st()));
  await sleep(300); await sendIt(page);
  await check(page, `${P} a message closes the list and is sent`, await waitFor(async () => /❯ half a message/.test(await h.screen()), 9000) && !(await st()).on, await tail(h, 6));
  await waitFor(async () => /❯ half a message[\s\S]*Done\./.test(await h.screen()), 9000);
  // Opened by keys, at the desk.
  await page.evaluate(() => ntSend('/tasks')); await sleep(400); await page.evaluate(() => ntSend('\r'));
  s = await until((x) => x.on && x.rows.length === 2);
  await check(page, `${P} opened by keys it looks the same`, !!s && !s.pad, JSON.stringify(s || await st()));
  await page.tap('.tk-close');
  s = await until((x) => !x.on && x.chip);
  await check(page, `${P} Close closes it`, s && s.chip === '2 in background' && (await h.agentBox()) === '', JSON.stringify(s || await st()));
};

scenarios.attention = async (page, h, w) => {
  // The first agent's own turn (the scenario before) ends first: of two that
  // finish within one refresh of the list, the banner names only one.
  const busy = async () => { const r = (await api('/api/windows')).find((x) => x.session === S && x.index === w.agent); return !r || r.status === 'working' || /Working…/.test(await capture(w.agent)); };
  await waitFor(async () => !(await busy()), 8000, 200);
  await sleep(2500);
  // Agent in another window finishes while we look at the shell.
  await paste(w.agent2, 'background job');
  await h.openWindow('e2e-shell');
  // (The first agent may still ring for the scenario before; the newest leads.)
  const text = () => page.evaluate(() => { const b = document.getElementById('need-banner'); return b && !b.hidden ? b.textContent : ''; });
  const banner = await waitFor(async () => { const b = await text(); return /e2e-agent2/.test(b) && b; }, 12000, 200) || await text();
  await check(page, 'attention: banner for another window', /e2e-agent2/.test(banner), banner);
  if (banner) {
    await page.click('#need-main');
    const there = await waitFor(() => page.evaluate(() => currentIndex), 5000);
    await check(page, 'attention: tap opens that window', there === w.agent2, String(there));
  }
};

// Something the chat can't render covers the agent's box (Claude's rewind
// list, a search picker): typing must not leak into it, and Send must not
// fire into it.
scenarios.overlay = async (page, h, w) => {
  await h.openWindow('e2e-agent');
  await h.type('/rewind');
  await sleep(300);
  // (Opened right after a new size, it is still no agent drawing itself again.)
  await page.evaluate(() => { chat.sizedAt = Date.now(); chat.keyedAt = 0; });
  await page.keyboard.press('Enter');
  const open = await waitFor(async () => /filter:/.test(await h.screen()), 5000);
  await check(page, 'overlay: unknown overlay is up', open);
  await h.type('hello');
  await sleep(800);
  const leak1 = /filter: \S/.test(await h.screen());
  await check(page, 'overlay: typing does not leak into it', !leak1, (await h.screen()).split('\n').filter((l) => /filter/.test(l))[0]);
  await page.keyboard.press('Enter');
  await sleep(1000);
  const sc = await h.screen();
  await check(page, 'overlay: send does not fire into it', !/REWOUND/.test(sc) && !/filter: \S/.test(sc));
  await check(page, 'overlay: message kept in the composer', (await h.val()) === 'hello', await h.val());
  await h.key('esc');
  const back = await waitFor(async () => (await h.agentBox()) !== null, 4000);
  await check(page, 'overlay: Esc returns to the input box', back !== null);
  // Now it links again: the kept text reaches the box on the next keystroke.
  await page.keyboard.type(' again', { delay: 25 });
  const box = await waitFor(async () => (await h.agentBox()) === 'hello again' && 'ok', 4000);
  await check(page, 'overlay: typing reaches the box afterwards', box, JSON.stringify(await h.agentBox()));
  await page.fill('#chat-input', ''); await page.dispatchEvent('#chat-input', 'input'); await sleep(600);
};

// Started with arguments: a list of conversations to pick from, a run that
// only prints.
scenarios.sessions = async (page, h, w) => {
  if (WIN) return;
  const P = 'sessions:';
  const bin = path.join(OUT, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(ROOT, 'e2e', 'fake-agent.js'))});\n`, { mode: 0o755 });
  await freshWindow(page, h, w);
  const claude = path.join(bin, 'claude');
  const seen = () => page.evaluate(() => {
    const box = document.getElementById('cc-sessions');
    const shown = (e) => !!e && !e.hidden && e.offsetHeight > 0 && getComputedStyle(e).visibility !== 'hidden';
    return {
      up: shown(box), rows: [...box.querySelectorAll('.ss-row')].map((e) => e.firstChild.textContent), more: shown(box.querySelector('.ss-down')) ? box.querySelector('.ss-down').textContent : '',
      pad: shown(document.getElementById('agent-elsewhere')), screen: shown(document.getElementById('chat-scroll')), ready: shown(document.getElementById('cc-transcript')) && document.getElementById('cc-transcript').dataset.empty,
      cols: nativeTerm.term.cols, ph: document.getElementById('chat-input').placeholder,
    };
  });
  const cols = (await seen()).cols;
  const open = async () => { await h.type(`${claude} --resume`); await sendIt(page); return waitFor(async () => { const s = await seen(); return s.up && s.rows.length && s; }, 8000); };
  let s = await open();
  await check(page, `${P} --resume is a list to tap`, s && s.rows.length === 4 && /^Conversation 1 /.test(s.rows[0]) && s.more === 'Show more (11)', JSON.stringify(await seen()));
  if (!s) return;
  await sleep(1200);
  s = await seen();
  await page.evaluate(() => ccStart()); await sleep(300); // its conversation was found
  await check(page, `${P} still there when the terminal is linked to a conversation`, (await seen()).up, JSON.stringify(await seen()));
  await check(page, `${P} instead of the screen, the arrow keys and "ready"`, s.up && !s.screen && !s.pad && !s.ready && (args.feed || s.ph === 'Pick a conversation above'), JSON.stringify(s));
  await check(page, `${P} the terminal keeps its width`, s.cols === cols, `${cols} -> ${s.cols}`);
  await page.tap('#cc-sessions .ss-down');
  s = await waitFor(async () => { const v = await seen(); return v.rows.length >= 13 && v; }, 12000);
  await check(page, `${P} more are added below, in order`, s && s.rows.every((r, i) => r.startsWith(`Conversation ${i + 1} `)), JSON.stringify(await seen()));
  const size = await page.$$eval('#cc-sessions .ss-row, #cc-sessions .ss-btn', (b) => Math.min(...b.map((e) => e.getBoundingClientRect().height)));
  await check(page, `${P} rows are big enough for a thumb`, size >= 44, String(size));
  await sleep(300);
  await page.locator('#cc-sessions .ss-row', { hasText: /^Conversation 3 / }).tap({ timeout: 4000 });
  await check(page, `${P} the one tapped is the one that opens`, await waitFor(async () => /❯ Conversation 3 about/.test(await h.screen()), 6000), await tail(h, 8));
  await check(page, `${P} and the list goes`, await waitFor(async () => !(await seen()).up && (await seen()).screen, 5000), JSON.stringify(await seen()));
  await h.type('/exit'); await sleep(400); await sendIt(page);
  await waitFor(async () => (await h.target()) === 'shell', 8000);
  await clearComposer(page);

  await open();
  await page.fill('#cc-sessions .ss-find', 'gripper');
  s = await waitFor(async () => { const v = await seen(); return v.rows.length && v.rows.every((r) => /gripper/.test(r)) && v; }, 5000);
  await check(page, `${P} searching filters it`, s, JSON.stringify(await seen()));
  await page.fill('#cc-sessions .ss-find', 'zzz');
  await check(page, `${P} nothing found, and the search stays`, await waitFor(async () => { const v = await seen(); return v.up && !v.rows.length; }, 5000), JSON.stringify(await seen()));
  await page.fill('#cc-sessions .ss-find', '');
  await waitFor(async () => (await seen()).rows.length, 5000);
  await page.tap('#cc-sessions [data-ss="esc"]');
  await check(page, `${P} Cancel leaves it`, await waitFor(async () => !(await seen()).up && (await h.target()) === 'shell', 8000), JSON.stringify(await seen()));

  // Scrolled back in tmux (from Screen, or at the desk) the list can't be read.
  if (ENGINE === 'tmux') {
    const env = { ...process.env, TMUX_TMPDIR: path.join(OUT, `tmux-${process.pid}`) };
    delete env.TMUX;
    const x = await page.evaluate(() => ({ s: nativeTerm.session, i: nativeTerm.index }));
    const T = `${x.s}:${x.i}`;
    const tm = (...a) => execFileSync('tmux', a, { env, encoding: 'utf8' }).trim();
    const back = async () => {
      tm('copy-mode', '-t', T); tm('send-keys', '-t', T, '-X', '-N', '60', 'scroll-up');
      return waitFor(() => page.evaluate(() => paneScrolled()), 4000);
    };
    await h.type('seq 200'); await sendIt(page); await sleep(800);
    await open(); await sleep(1500);
    await check(page, `${P} scrolled back in tmux, the list stays`, await back() && (await sleep(500), (await seen()).up), JSON.stringify(await seen()));
    await page.locator('#cc-sessions .ss-row', { hasText: /^Conversation 3 / }).tap({ timeout: 4000 });
    await check(page, `${P} ... and a tap still opens that one`, await waitFor(async () => /❯ Conversation 3 about/.test(await h.screen()), 6000), await tail(h, 8));
    await waitFor(async () => !(await seen()).up, 5000);
    await clearComposer(page); await h.type('/exit'); await sleep(400); await sendIt(page);
    await waitFor(async () => (await h.target()) === 'shell', 8000);
    await clearComposer(page);
    await open(); await back();
    await page.tap('#cc-sessions [data-ss="esc"]');
    await check(page, `${P} ... and one Cancel leaves it`, await waitFor(async () => !(await seen()).up && (await h.target()) === 'shell', 6000), JSON.stringify(await seen()));
  }

  await h.type(`${claude} -p "say something"`); await sendIt(page);
  await waitFor(async () => /print line 3/.test(await h.screen()), 6000);
  s = await seen();
  await check(page, `${P} -p shows what it prints, and is no conversation`, s.screen && !s.ready && (await h.target()) !== 'agent', JSON.stringify([s, await h.target()]));
  await check(page, `${P} -p gives the shell back`, await waitFor(async () => (await h.target()) === 'shell', 8000), await h.target());
};

// An agent's first start, tapped through; then full screen, never still.
scenarios.firstrun = async (page, h, w) => {
  const P = 'firstrun:';
  const x = await freshWindow(page, h, w);
  // Output that scrolled off (tmux keeps it, the page asks for it).
  const older = () => page.evaluate(() => { const e = document.getElementById('chat-older'); return e.offsetHeight ? e.textContent.length : 0; });
  if (ENGINE === 'tmux') {
    await setText(page, 'seq 70'); await sendIt(page);
    await check(page, `${P} what scrolled off is there`, await waitFor(async () => (await older()) > 0, 6000));
    await settledShell(page, h);
  }
  await h.type(NODE('fake-firstrun.js')); await sendIt(page);
  const card = () => page.evaluate(() => ({
    q: document.getElementById('cc-menu').hidden ? null : document.getElementById('cc-menu-q').textContent,
    opts: document.getElementById('cc-menu').hidden ? [] : [...document.querySelectorAll('#cc-menu-opts button')].filter((b) => b.offsetHeight).map((b) => b.textContent.trim()),
    pad: !document.getElementById('agent-elsewhere').hidden, ph: document.getElementById('chat-input').placeholder,
  }));
  const asks = (re) => waitFor(async () => { const c = await card(); return re.test(c.q || '') && c; }, 6000);
  const tap = (t) => page.locator('#cc-menu-opts button', { hasText: t }).first().tap();
  let c = await asks(/^Choose the text style/);
  await check(page, `${P} the theme picker is buttons`, c && c.opts.length === 3 && /^Dark mode/.test(c.opts[1]), JSON.stringify(await card()));
  if (!c) return;
  await tap('Dark mode');
  await waitFor(async () => (await card()).opts.length === 1, 6000);
  await check(page, `${P} a page that waits for Enter is one button`, /Continue/.test((await card()).opts[0]), JSON.stringify(await card()));
  await tap('Continue');
  c = await asks(/^Trust this folder/);
  await check(page, `${P} the trust question is buttons`, c && c.opts.length === 2 && c.ph === 'Pick an option above', JSON.stringify(await card()));
  await tap('Yes, I trust');
  await check(page, `${P} its full-screen box is found`, await waitFor(async () => (await h.target()) === 'agent' && (await h.agentBox()) !== null, 6000), await h.label());
  await check(page, `${P} the picks arrived`, /Agent v1 {2}Dark mode/.test(await h.screen()), await tail(h, 6));
  await sleep(1200);
  await check(page, `${P} the hint in its box is not taken for a draft`, (await h.val()) === '', await h.val());
  // Only the live part: rules and marks of the agent's own box.
  const seen = () => page.evaluate(() => document.getElementById('chat-scroll').innerText);
  await check(page, `${P} one message box, not two`, !/─{12}/.test(await seen()) && !/fix the bracket/.test(await seen()), (await seen()).slice(-300));
  await h.type('hello there'); await sleep(700);
  await check(page, `${P} what is typed is shown once`, !/hello there/.test(await seen()) && /hello there/.test(await h.screen()), (await seen()).slice(-300));
  await sendIt(page);
  await check(page, `${P} a message arrives`, await waitFor(async () => /● ok/.test(await h.screen()), 4000), await tail(h, 6));

  // A page without options, while the snow keeps falling.
  await h.type('/help'); await sleep(500); await sendIt(page);
  await check(page, `${P} an open page brings keys to drive it, though it never stops drawing`, await waitFor(async () => (await card()).pad, 5000), JSON.stringify(await card()));
  await page.tap('[data-pad="down"]'); await sleep(200); await page.tap('[data-pad="down"]');
  await check(page, `${P} the keys reach it`, await waitFor(async () => !/help line 1\s*\n/.test(await h.screen()) && /help line 3\s*\n/.test(await h.screen()), 3000), (await h.screen()).slice(0, 200));
  const size = await page.$$eval('.key-pad button', (b) => Math.min(...b.map((e) => e.getBoundingClientRect().height)));
  await check(page, `${P} they are big enough for a thumb`, size >= 44, String(size));
  await page.tap('[data-pad="esc"]');
  await check(page, `${P} ... and it goes away with the page`, await waitFor(async () => !(await card()).pad && (await h.agentBox()) !== null, 4000), JSON.stringify(await card()));

  // Signing in: a code from another page, pasted into the message field.
  await h.type('/code'); await sleep(500); await sendIt(page);
  await waitFor(async () => /Paste code here/.test(await h.screen()), 4000);
  await sleep(1200);
  // (While such a page is open the agent isn't recognised: a poll just then.)
  await waitFor(() => page.evaluate(() => chat.tuiSw.kind === 'unknown'), 5000);
  const views = await page.evaluate(async () => { const was = ccMode(); clearTimeout(chat.ccTimer); await ccPoll(); return [was, ccMode()]; });
  await check(page, `${P} an open page doesn't switch the view`, views[0] && views[1], String(views));
  await setText(page, 'abc-123#xyz'); await sendIt(page);
  await check(page, `${P} a sign-in code can be pasted and sent`, await waitFor(async () => /signed in with abc-123#xyz/.test(await h.screen()), 5000), await tail(h, 6));
  await waitFor(async () => (await h.agentBox()) !== null, 4000);
  await clearComposer(page);

  // (No transcript: after a while the page shows the screen itself.)
  await waitFor(() => page.evaluate(() => !ccMode()), 12000);
  await sleep(300);
  await check(page, `${P} nothing of the shell above its screen`, (await older()) === 0, String(await older()));
  // Rows that only count as wrapped (Windows' console) keep their indent.
  const lines = () => page.evaluate(() => [...document.querySelectorAll('#chat-live .chat-line')].map((e) => e.textContent));
  await check(page, `${P} rows stay rows, with their indent`, (await lines()).some((l) => /^ {3}indented three\s*$/.test(l)), JSON.stringify((await lines()).slice(0, 6)));

  // The app's screen has more rows than fit: a swipe reaches the first one,
  // and only then scrolls the app.
  const at = () => page.evaluate(() => { const s = document.getElementById('chat-scroll'); return { top: Math.round(s.scrollTop), max: s.scrollHeight - s.clientHeight, app: s.classList.contains('chat-app-scroll') }; });
  // (Whatever the fonts here.)
  await page.evaluate(() => { document.getElementById('chat-pending').style.minHeight = '160px'; });
  await sleep(400);
  const cdp = await page.context().newCDPSession(page).catch(() => null); // Chromium only
  await check(page, `${P} a swipe is the app's to have`, (await at()).app, JSON.stringify([await at(), await page.evaluate(() => [nativeTerm.pane, nativeTerm.term.modes.mouseTrackingMode, nativeTerm.term.buffer.active.type, chatEl('chat-view').className])]));
  if (cdp && (await at()).app) {
    const swipe = async (from, to) => {
      const send = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === null ? [] : [{ x: 200, y }] });
      await send('touchStart', from);
      for (let i = 1; i <= 10; i++) { await send('touchMove', from + (to - from) * i / 10); await sleep(16); }
      await sleep(80); // no flick
      await send('touchEnd', null);
      await sleep(300);
    };
    const scrolled = async () => +((/scrolled (\d+)/.exec(await h.screen()) || [])[1] || 0);
    const a = await at();
    await swipe(200, 200 + Math.min(100, a.max - 20));
    const b = await at();
    await check(page, `${P} a swipe brings hidden rows into view`, a.max > 100 && a.top === a.max && b.top < a.top - 50 && (await scrolled()) === 0, JSON.stringify([a, b, await scrolled()]));
    await swipe(200, 440); await swipe(200, 440);
    await check(page, `${P} ... up to the first one, then scrolls the app`, (await at()).top === 0 && await waitFor(async () => (await scrolled()) > 0, 3000), JSON.stringify([await at(), await scrolled()]));
    // The button brings back both: the page and the app.
    const latest = () => page.evaluate(() => !document.getElementById('chat-jump').hidden);
    const shown = await latest();
    await page.tap('#chat-jump');
    await check(page, `${P} ... Latest: back at the end of both`, shown && await waitFor(async () => (await scrolled()) === 0 && (await at()).top >= (await at()).max - 1 && !(await latest()), 4000), JSON.stringify([shown, await at(), await scrolled(), await latest()]));
    await swipe(200, 440); await swipe(200, 440); await swipe(200, 440);
    await swipe(440, 200); await swipe(440, 200); await swipe(440, 200);
    await check(page, `${P} ... and back down again`, (await at()).top >= (await at()).max - 1 && await waitFor(async () => (await scrolled()) === 0, 3000), JSON.stringify([await at(), await scrolled()]));
    // The same with a mouse wheel.
    await page.mouse.move(200, 300);
    for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, -120); await sleep(40); }
    await check(page, `${P} a mouse wheel does the same`, (await at()).top === 0 && await waitFor(async () => (await scrolled()) > 0, 3000), JSON.stringify([await at(), await scrolled()]));
    for (let i = 0; i < 16; i++) { await page.mouse.wheel(0, 120); await sleep(40); }
  }
  await page.evaluate(() => { document.getElementById('chat-pending').style.minHeight = ''; });

  // From full screen to the normal one, by way of an open question.
  await h.type('/classic'); await sleep(500); await sendIt(page);
  await check(page, `${P} an open question can be answered`, await waitFor(async () => (await card()).ph === 'Type your answer', 5000), JSON.stringify(await card()));
  const waits = () => page.evaluate(() => [...document.getElementById('chat-pending').children].map((e) => e.textContent));
  await check(page, `${P} ... or skipped, with no keys that do nothing`, await waitFor(async () => (await page.$$eval('[data-pad]', (b) => b.filter((x) => x.offsetHeight).map((x) => x.textContent).join())) === 'Skip', 4000));
  await check(page, `${P} the command that opened it has arrived`, await waitFor(async () => !(await waits()).length, 3000), JSON.stringify(await waits()));
  await setText(page, 'too tall'); await sendIt(page);
  await check(page, `${P} the answer is not listed as a message`, !(await waits()).length, JSON.stringify(await waits()));
  await check(page, `${P} ... and the answer arrives`, await waitFor(async () => /● noted: too tall/.test(await h.screen()), 5000), await tail(h, 6));
  await waitFor(async () => (await h.agentBox()) !== null && !/─{12}/.test(await seen()), 4000);
  await check(page, `${P} on the normal screen too its box is shown once`, (await h.agentBox()) !== null && !/─{12}/.test(await seen()), (await seen()).slice(-300));
  await h.type('still here'); await sleep(500); await sendIt(page);
  await check(page, `${P} and messages arrive`, await waitFor(async () => /❯ still here\s+● ok/.test(await h.screen()), 4000), await tail(h, 6));
  await clearComposer(page);
  await h.key('ctrl-c');
  await settledShell(page, h);

};

// A list or a sheet over the terminal, with the keyboard of its name field: not
// a word about the terminal's size, and a computer that has it open gets its own.
scenarios.covered = async (page, h, w) => {
  if (ENGINE !== 'native') return;
  const P = 'covered:';
  const x = await freshWindow(page, h, w);
  const { connect } = require('../lib/upteld/client');
  const desk = await connect({ ns: NS, autostart: false });
  const size = async () => { const v = (await desk.ls()).find((o) => o.target === `${S}:${x.i}`); return `${v.cols}x${v.rows}`; };
  const full = page.viewportSize();
  try {
    await desk.attach(`${S}:${x.i}`, { cols: 120, rows: 30 });
    desk.write('#');
    await check(page, `${P} the computer has the size`, await waitFor(async () => (await size()) === '120x30', 4000), await size());
    await page.evaluate(() => createSession());
    await page.waitForSelector('#new-session-modal.open');
    await page.setViewportSize({ width: full.width, height: 380 });
    await sleep(700);
    await check(page, `${P} the keyboard of another field leaves it alone`, (await size()) === '120x30', await size());
    await page.setViewportSize(full);
    await page.goBack(); await sleep(700);
    await check(page, `${P} ... also once the sheet is closed`, (await size()) === '120x30', await size());
    await page.tap('#size-away');
    const mine = await waitFor(async () => !/^120x/.test(await size()) && size(), 4000);
    await check(page, `${P} the phone takes the size`, mine, await size());
    await page.evaluate(() => createSession());
    await check(page, `${P} covered for a moment, it gives the size back`, await waitFor(async () => (await size()) === '120x30', 5000), await size());
    await page.goBack();
    await check(page, `${P} ... and has it again when it is in view`, await waitFor(async () => (await size()) === mine, 5000), `${await size()} / ${mine}`);
  } finally { await page.setViewportSize(full); desk.close(); }
};

// The key bar of the terminal view: one row, swiped; ⋯ floats over the terminal.
scenarios.keys = async (page, h) => {
  await h.openWindow('e2e-shell');
  // (Picked, as a user does. chat.forceTerm is for a full-screen program, and ends at the next prompt.)
  await page.evaluate(() => { if (chatActive()) toggleChatView(); toggleKeybar(true); });
  await sleep(700);
  const sent = [];
  const onRequest = (r) => { const m = /\/api\/(?:action\/[^/]+\/[^/]+\/key-(.*)|(key|macro)\/)/.exec(r.url()); if (m) sent.push(m[1] || JSON.parse(r.postData() || '{}').seq || JSON.parse(r.postData() || '{}').text); };
  page.on('request', onRequest);
  const cdp = await page.context().newCDPSession(page).catch(() => null); // Chromium only
  const at = (sel) => page.evaluate((q) => { const r = document.querySelector(q).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; }, sel);
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const size = () => page.evaluate(() => [nativeTerm.term.cols, nativeTerm.term.rows, document.getElementById('terminal-wrapper').clientHeight, document.querySelector('.keybar-rows').offsetHeight].join());
  const got = async (want) => { await waitFor(async () => sent.length >= want.length, 3000); await sleep(150); const s = sent.splice(0); return s.join() === want.join() || s; };
  const strip = () => page.evaluate(() => Math.round(document.getElementById('keybar-strip').scrollLeft));
  const type = async (t) => { await page.evaluate(() => nativeTerm.term.focus()); await page.keyboard.type(t); };
  const vp = page.viewportSize();
  try {
    const small = await page.evaluate(() => [...document.querySelectorAll('.keybar-rows .key')].filter((b) => b.offsetParent && (b.offsetWidth < 44 || b.offsetHeight < 44)).map((b) => b.textContent));
    await check(page, 'keys: one row, each key at least 44 px', !small.length && (await page.evaluate(() => document.querySelector('.keybar-rows').offsetHeight)) < 80, small.join());
    const first = await page.evaluate(() => [...document.querySelectorAll('#keybar-strip .key')].filter((b) => b.getBoundingClientRect().right <= document.getElementById('keybar-strip').getBoundingClientRect().right + 1).map((b) => b.dataset.key || b.dataset.mod).join());
    await check(page, 'keys: the most used are in sight', /^esc,tab,up,down,enter/.test(first), first);

    // ⋯: nothing about the terminal's size changes.
    const before = await size();
    await page.evaluate(() => { window.fits = 0; const f = nativeTerm.ws.send; nativeTerm.ws.send = function (d) { if (/"type":"resize"/.test(d)) window.fits++; return f.call(this, d); }; });
    await page.tap('[data-toggle="more"]'); await sleep(700);
    const open = await page.evaluate(() => ({ panel: document.getElementById('keybar-panel').offsetHeight, fits: window.fits, row: (() => { const b = nativeTerm.term.buffer.active, s = document.querySelector('#terminal-native .xterm-screen').getBoundingClientRect(); return s.top + (b.cursorY + 1) * s.height / nativeTerm.term.rows; })(), top: document.getElementById('keybar-panel').getBoundingClientRect().top }));
    await check(page, 'keys: ⋯ opens over the terminal, which keeps its size', open.panel > 88 && open.fits === 0 && await size() === before, JSON.stringify([open, before, await size()]));
    await check(page, 'keys: the line being typed on stays above it', open.row <= open.top + 1, JSON.stringify(open));
    await type('abc'); await sleep(300); sent.length = 0;
    await page.tap('.keybar-panel [data-key="backspace"]');
    await check(page, 'keys: its keys work, and it stays open for the next', await got(['backspace']) === true && await page.evaluate(() => !document.getElementById('keybar-panel').hidden));
    // Fill the screen: the prompt is on the last line now.
    await type('x; for i in $(seq 80); do echo line $i; done'); await page.keyboard.press('Enter');
    const last = await waitFor(() => page.evaluate(() => {
      const b = nativeTerm.term.buffer.active, s = document.querySelector('#terminal-native .xterm-screen').getBoundingClientRect(), p = document.getElementById('keybar-panel').getBoundingClientRect();
      return b.cursorY > nativeTerm.term.rows - 4 && s.top + (b.cursorY + 1) * s.height / nativeTerm.term.rows <= p.top + 1;
    }), 5000);
    await check(page, 'keys: ... also as the output reaches the bottom', last && await size() === before, await size());
    sent.length = 0;
    await page.tap('.keybar-panel [data-macro-idx="1"]');
    await check(page, 'keys: a macro is typed, and the panel makes way', await got(['/clear']) === true && await page.evaluate(() => document.getElementById('keybar-panel').hidden && !document.getElementById('terminal-wrapper').classList.contains('terminal-slid')));
    await page.tap('[data-toggle="more"]'); await sleep(200);
    const mid = await at('#terminal-wrapper');
    await page.touchscreen.tap(mid.x, mid.y - mid.h / 4); await sleep(300);
    await check(page, 'keys: a tap elsewhere closes it', await page.evaluate(() => document.getElementById('keybar-panel').hidden && document.querySelector('[data-toggle="more"]').getAttribute('aria-expanded') === 'false') && await size() === before);

    // The row.
    sent.length = 0;
    for (const k of ['esc', 'up', 'enter']) await page.tap(`#keybar-strip [data-key="${k}"]`);
    const taps = await got(['esc', 'up', 'enter']);
    await check(page, 'keys: a tap sends its key, once', taps === true, String(taps));
    if (cdp) {
      const c = await at('#keybar-strip [data-key="enter"]');
      await touch('touchStart', c.x, c.y);
      for (let i = 1; i <= 12; i++) { await touch('touchMove', c.x - i * 14, c.y); await sleep(16); }
      await touch('touchEnd'); await sleep(500);
      await check(page, 'keys: a swipe that starts on a key moves the row and sends nothing', await strip() > 60 && !sent.length, JSON.stringify([await strip(), sent]));
      sent.length = 0;
      await page.evaluate(() => { document.getElementById('keybar-strip').scrollLeft = 0; });
      const d = await at('#keybar-strip [data-key="down"]');
      await touch('touchStart', d.x, d.y); await sleep(900);
      const held = sent.length;
      for (let i = 1; i <= 6; i++) { await touch('touchMove', d.x - i * 5, d.y); await sleep(16); }
      await sleep(400);
      const on = sent.length;
      await touch('touchEnd'); await sleep(500);
      const end = sent.length; await sleep(400);
      await check(page, 'keys: held it repeats, also as the finger drifts, and stops when let go', held > 1 && on > held && sent.length === end && sent.every((k) => k === 'down') && await strip() === 0, JSON.stringify([held, on, end, sent.length, await strip()]));
    }
    if (cdp) { // more macros than fit: swiped as well, and still picked up to reorder
      await page.evaluate(() => { userMacros = ['one', 'two', 'three', 'four'].map((t) => ({ label: `my ${t}`, text: t })); renderMacros(); });
      await page.tap('[data-toggle="more"]'); await sleep(300);
      sent.length = 0;
      const m = await at('#keybar-macros-row [data-macro-idx="2"]');
      await touch('touchStart', m.x, m.y);
      for (let i = 1; i <= 20; i++) { await touch('touchMove', m.x - i * 14, m.y); await sleep(16); }
      await touch('touchEnd'); await sleep(500);
      const swiped = await page.evaluate(() => document.getElementById('keybar-macros-row').scrollLeft);
      await page.evaluate(() => { document.getElementById('keybar-macros-row').scrollLeft = 9999; }); await sleep(300);
      const from = await at('#keybar-macros-row [data-macro-idx="8"]'), to = await at('#keybar-macros-row [data-macro-idx="6"]');
      await touch('touchStart', from.x, from.y); await sleep(900);
      for (let i = 1; i <= 10; i++) { await touch('touchMove', from.x + (to.x - to.w / 4 - from.x) * i / 10, from.y); await sleep(16); }
      await touch('touchEnd'); await sleep(400);
      const order = await page.evaluate(() => userMacros.map((x) => x.text).join());
      await check(page, 'keys: many macros are swiped, and one held is moved', swiped > 60 && !sent.length && order === 'one,four,two,three', JSON.stringify([swiped, sent, order]));
      await page.evaluate(() => { userMacros = []; saveUserMacros([]); renderMacros(); toggleMoreKeys(false); });
    }
    // Ctrl is far along the row: once on, it stays in sight.
    sent.length = 0;
    await page.evaluate(() => { document.getElementById('keybar-strip').scrollLeft = 9999; }); await sleep(200);
    await page.tap('[data-mod="shift"]');
    await page.evaluate(() => { document.getElementById('keybar-strip').scrollLeft = 0; }); await sleep(200);
    const mod = await page.evaluate(() => { const r = document.querySelector('[data-mod="shift"]').getBoundingClientRect(), v = document.getElementById('keybar-strip').getBoundingClientRect(); return { on: document.querySelector('[data-mod="shift"]').dataset.state, seen: r.left >= v.left - 1 && r.right <= v.right + 1 }; });
    await page.tap('#keybar-strip [data-key="tab"]');
    const chord = await got(['BTab']);
    await check(page, 'keys: a modifier that is on stays in sight, and is used', mod.on === 'armed' && mod.seen && chord === true, JSON.stringify([mod, chord]));
    await page.setViewportSize({ width: 320, height: 568 }); await sleep(500);
    const fits = await page.evaluate(() => [...document.querySelectorAll('.keybar-row > .key')].filter((b) => b.offsetParent).every((b) => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.width >= 44; }) && document.documentElement.scrollWidth <= innerWidth);
    await check(page, 'keys: on a narrow phone ⋯ and × stay on the screen', fits);
  } finally {
    page.off('request', onRequest);
    await page.setViewportSize(vp);
    await page.evaluate(() => { toggleKeybar(false); if (!chatActive()) toggleChatView(); });
  }
  await check(page, 'keys: the messages are back for what comes next', await page.evaluate(() => chatActive()));
};

scenarios.latency = async (page, h, w, ctx) => {
  await h.openWindow('e2e-agent');
  await page.click('#chat-input');
  await page.keyboard.type('fast typing over a slow link', { delay: 5 });
  const synced = await waitFor(async () => (await h.agentBox()) === 'fast typing over a slow link', 4000);
  await check(page, 'latency: fast typing arrives intact', synced, await h.agentBox());
  // Drop the connection mid-draft, keep typing, then let it reconnect.
  ctx.proxy.dropAll();
  await sleep(200);
  await page.keyboard.type(' plus more', { delay: 5 });
  const offline = await page.evaluate(() => document.getElementById('chat-view').dataset.conn || '');
  await check(page, 'latency: connection loss is shown', /offline|reconnect/i.test(offline), offline);
  const back = await waitFor(() => page.evaluate(() => nativeTerm.ws && nativeTerm.ws.readyState === 1), 8000);
  await check(page, 'latency: reconnects by itself', back);
  const resync = await waitFor(async () => (await h.agentBox()) === 'fast typing over a slow link plus more', 5000);
  await check(page, 'latency: draft re-synced after reconnect', resync, await h.agentBox());
  await page.keyboard.press('Enter');
  const got = await waitFor(async () => /❯ fast typing over a slow link plus more/.test((await h.screen()).replace(/\n {2}/g, ' ')), 5000);
  await check(page, 'latency: send after reconnect delivered', got);
  await waitFor(async () => /Done\./.test(await h.screen()), 6000);
};

scenarios.files = async (page, h, w) => {
  await h.openWindow('e2e-agent');
  await h.type('show files');
  await page.keyboard.press('Enter');
  // Tap only once this reply is complete (the working line is gone).
  await waitFor(async () => { const sc = await h.screen(); return /show files/.test(sc) && !/Working…/.test(sc) && /Done\./.test(sc.split('show files').pop()); }, 15000, 200);
  const link = await waitFor(() => page.$('.file-link[data-ok="1"][data-path*="board.kicad_pcb"]'), 8000, 200);
  await check(page, 'files: path in output is a link', !!link);
  if (link) {
    // By selector: the view may draw the line anew between finding it and clicking.
    await page.locator('.file-link[data-ok="1"][data-path*="board.kicad_pcb"]').first().click();
    const ecad = await waitFor(() => page.evaluate(() => {
      const v = document.getElementById('fb-viewer'), b = document.getElementById('fb-viewer-body');
      return v && !v.hidden && b && !b.querySelector('.error-state, .loading-state') && b.children.length ? 'ok' : '';
    }), 12000, 200);
    await check(page, 'files: .kicad_pcb opens the KiCad viewer and renders', ecad, await page.evaluate(() => document.getElementById('fb-viewer-body').innerText.slice(0, 120)));
    await page.click('#fb-viewer-close');
    await sleep(500);
  }
  const stl = await page.$('.file-link[data-ok="1"][data-path*="part.stl"]');
  await check(page, 'files: .stl path is a link', !!stl);
  if (stl) {
    await page.locator('.file-link[data-ok="1"][data-path*="part.stl"]').first().click();
    const model = await waitFor(() => page.evaluate(() => {
      const v = document.getElementById('fb-viewer'), b = document.getElementById('fb-viewer-body');
      return v && !v.hidden && b && b.querySelector('canvas') && !b.querySelector('.error-state') ? 'ok' : '';
    }), 12000, 200);
    await check(page, 'files: .stl opens the 3D viewer and renders', model, await page.evaluate(() => (document.getElementById('fb-viewer-body') || {}).innerText || ''));
    await page.click('#fb-viewer-close');
    await sleep(500);
  }
  // The file browser itself still opens these viewers.
  await page.evaluate(() => openFiles());
  await page.waitForSelector('#files-view.active', { timeout: 5000 }).catch(() => {});
  const row = await waitFor(() => page.$('.file-row:has-text("e2e")'), 5000);
  await check(page, 'files: file browser lists the repo', !!row);
  await page.evaluate(() => closeFiles());
};

// Real Claude, bubble mode: /model's picker must be a card, and the composer
// must type into Claude's box again once the picker is gone.
scenarios.realModel = async (page, h, w) => {
  await h.openWindow('e2e-claude');
  // Claude up (its box on screen) and the window mapped to its transcript.
  const up = await waitFor(async () => (await h.agentBox()) !== null, 30000, 300);
  await check(page, 'real: claude started', up !== null, (await h.screen()).slice(-400));
  const mapped = await waitFor(() => page.evaluate(() => ccMode()), 15000, 300);
  await check(page, 'real: bubble (transcript) mode', mapped);
  await h.type('/model');
  await sleep(400);
  await page.keyboard.press('Enter');
  const card = await waitFor(() => page.evaluate(() => {
    const m = document.getElementById('cc-menu');
    return m && !m.hidden && !document.getElementById('cc-card').hidden ? document.querySelectorAll('#cc-menu-opts button[data-n]').length : 0;
  }), 10000, 200);
  await check(page, 'real: /model picker shows as a card', card >= 2, (await h.screen()).split('\n').filter((l) => l.trim()).slice(-14).join(' / '));
  if (card) {
    // Pick the option that is already current: nothing about the user's
    // default changes.
    const sel = await page.$('#cc-menu-opts button.cc-opt-sel') || await page.$('#cc-menu-opts button[data-n]');
    await sel.click();
    const closed = await waitFor(() => page.evaluate(() => document.getElementById('cc-menu').hidden), 8000, 200);
    await check(page, 'real: card closes after the pick', closed);
  } else {
    await h.key('esc');
    await sleep(800);
  }
  // Typing afterwards goes to Claude's input box, not a leftover command.
  await sleep(800);
  await h.type('hello there');
  const box = await waitFor(async () => (await h.agentBox()) === 'hello there' && 'ok', 6000, 200);
  await check(page, 'real: typing after the picker reaches the input box', box, JSON.stringify(await h.agentBox()));
  // Clear the draft without sending it (no model call).
  await page.fill('#chat-input', '');
  await page.dispatchEvent('#chat-input', 'input');
  await sleep(800);
  await check(page, 'real: draft cleared', (await h.agentBox()) === '', JSON.stringify(await h.agentBox()));
};

// The phone way: type part of it, tap the suggestion, tap Send.
scenarios.realModelTap = async (page, h, w) => {
  await h.openWindow('e2e-claude');
  await waitFor(() => page.evaluate(() => ccMode()), 15000, 300);
  await h.type('/mo');
  const sug = await waitFor(async () => (await h.suggestLabels()).includes('/model') && 'ok', 6000, 200);
  await check(page, 'real tap: /mo suggests /model', sug, JSON.stringify(await h.suggestLabels()));
  await page.locator('#chat-suggest .chat-suggest-label', { hasText: /^\/model$/ }).first().tap();
  await sleep(500);
  const trace = [];
  trace.push('after pick val=' + JSON.stringify(await h.val()) + ' box=' + JSON.stringify(await h.agentBox()));
  await page.tap('.chat-send');
  for (let i = 0; i < 8; i++) { await sleep(500); trace.push(`t+${(i + 1) * 500} val=${JSON.stringify(await h.val())} box=${JSON.stringify(await h.agentBox())} menu=${await page.evaluate(() => !document.getElementById('cc-menu').hidden)}`); }
  const card = await page.evaluate(() => !document.getElementById('cc-menu').hidden && document.querySelectorAll('#cc-menu-opts button[data-n]').length);
  await check(page, 'real tap: /model picker shows as a card', card >= 2, trace.join('\n   ') + '\n   screen: ' + (await h.screen()).split('\n').filter((l) => l.trim()).slice(-12).join(' / '));
  if (card) {
    await (await page.$('#cc-menu-opts button.cc-opt-sel') || await page.$('#cc-menu-opts button[data-n]')).click();
  } else { await h.key('esc'); }
  await sleep(1200);
  await page.fill('#chat-input', ''); await page.dispatchEvent('#chat-input', 'input'); await sleep(600);
};

// ---- Gemini / Copilot -------------------------------------------------------
async function agentState(page) {
  return page.evaluate(() => {
    const a = currentAgent();
    const r = agentRead();
    const m = document.getElementById('cc-menu');
    return {
      kind: composerKind(), id: a && a.id, box: r ? r.text : null, cc: ccMode(),
      ph: document.getElementById('chat-input').placeholder,
      menu: !m.hidden ? document.getElementById('cc-menu-q').textContent + ' :: ' + [...document.querySelectorAll('#cc-menu-opts button')].map((b) => b.textContent).join(' | ') : '',
    };
  });
}
const dbgRead = (page, tag) => process.env.E2E_DEBUG ? page.evaluate((tag) => {
  const t = nativeTerm.term, b = t.buffer.active, a = currentAgent();
  const r = a ? a.readInput(b, t.rows) : null;
  const rows = [];
  let top = 0; for (let y = t.rows - 1; y >= 0; y--) { const l = b.getLine(b.baseY + y); if (l && /\u2580{5}/.test(l.translateToString(true))) { top = y; break; } }
  for (let y = Math.max(0, top - 2); y < Math.min(t.rows, top + 9); y++) {
    const l = b.getLine(b.baseY + y); if (!l) continue;
    let attrs = '';
    for (let x = 0; x < t.cols; x++) { const c = l.getCell(x); if (!c) break; const ch = c.getChars() || ' '; if (ch === ' ') { attrs += '.'; continue; } attrs += c.isInverse() ? 'I' : c.isDim() ? 'd' : c.getFgColorMode() ? (c.isFgRGB() ? 'R' : 'P') : 'n'; }
    rows.push(`${String(y).padStart(2)} ${l.translateToString(true).slice(0, 38).padEnd(38)} | ${attrs}`);
  }
  let fgs = '';
  for (const dy of [1, 3, 4, 5, 6]) { const l = b.getLine(b.baseY + top + dy); fgs += `\n   row+${dy}:`; if (l) { let last = ''; for (let x = 0; x < t.cols; x++) { const c = l.getCell(x); if (!c) break; const ch = c.getChars() || ' '; const k = (c.isFgDefault() ? 'def' : c.getFgColor().toString(16)) + (c.isDim() ? 'D' : '') + (c.isInverse() ? 'I' : ''); if (ch !== ' ' || c.isInverse()) { if (k !== last) { fgs += ` [${k}]`; last = k; } fgs += ch; } } } }
  return `[${tag}] fg:${fgs}\n[${tag}] agent=${a && a.id} cursor=${b.cursorX},${b.cursorY} read=${JSON.stringify(r && { text: r.text, menu: r.menu })}\n` + rows.join('\n');
}, tag).then((x) => console.log(x)) : null;
const tail = async (h, n = 12) => (await h.screen()).split('\n').filter((l) => l.trim()).slice(-n).join(' / ');
const clearComposer = async (page) => { await page.fill('#chat-input', ''); await page.dispatchEvent('#chat-input', 'input'); };

async function agentScenario(page, h, w, id, label, opts) {
  const P = `${id}:`;
  await h.openWindow(`e2e-${id}`);
  // Start-up: an agent may first ask (folder trust). That must arrive as a
  // card; answer with a for-this-session option so nothing is remembered.
  let st;
  const t0 = Date.now();
  let sawCard = '';
  while (Date.now() - t0 < 40000) {
    st = await agentState(page);
    if (st.box !== null && st.kind === 'agent') break;
    if (st.menu) {
      sawCard = st.menu;
      if (process.env.E2E_DEBUG) console.log(`[${id} dialog]\n` + (await h.screen()).split('\n').filter((l) => l.trim()).slice(-24).join('\n'));
      const btns = await page.$$('#cc-menu-opts button[data-n]');
      let pick = null;
      for (const b of btns) {
        const t = await b.textContent();
        // Gemini only offers lasting trust; its home is the test's own.
        if ((/session|yes, proceed|^\s*1\.\s*yes\s*$/i.test(t) && !/always|remember|don.t ask|all/i.test(t))
            || (id === 'gemini' && /^\s*1\.\s*Trust folder/i.test(t))) { pick = b; break; }
      }
      if (!pick) break;
      // By its text: the card is rebuilt whenever the agent redraws.
      const txt = (await pick.textContent().catch(() => '')).trim();
      await page.locator('#cc-menu-opts button', { hasText: txt }).first().click({ timeout: 3000 }).catch(() => {});
      await sleep(2500);
      continue;
    }
    await sleep(500);
  }
  if (sawCard) console.log(`  ${id} start-up card: ${sawCard}`);
  await check(page, `${P} started, input box read`, st.box !== null, JSON.stringify(st) + ' | ' + await tail(h));
  await check(page, `${P} detected as ${id}`, st.kind === 'agent' && st.id === id, JSON.stringify({ kind: st.kind, id: st.id }));
  await check(page, `${P} placeholder names it`, new RegExp(label).test(st.ph), st.ph);
  await check(page, `${P} empty box reads empty`, st.box === '', JSON.stringify(st.box));

  // Linked typing.
  await dbgRead(page, 'empty');
  if (process.env.E2E_DEBUG) await page.evaluate(() => { window.__sent = []; const o = ntSend; window.ntSend = ntSend = function (d) { window.__sent.push(JSON.stringify(d)); return o.apply(this, arguments); }; });
  await h.type('hello wor');
  await sleep(700);
  if (process.env.E2E_DEBUG) console.log('[sent]', await page.evaluate(() => JSON.stringify({ sent: window.__sent, link: chat.link, linkOff: chat.linkOff, kind: composerKind(), mode: chat.mode, ws: nativeTerm.ws && nativeTerm.ws.readyState, q: nativeTerm.queue.length })));
  await dbgRead(page, 'typed');
  const linked = await waitFor(async () => (await agentState(page)).box === 'hello wor' && 'ok', 5000, 200);
  await check(page, `${P} typing mirrors into its box`, linked, JSON.stringify((await agentState(page)).box) + ' | ' + await tail(h, 6));
  await clearComposer(page);
  const cleared = await waitFor(async () => (await agentState(page)).box === '' && 'ok', 5000, 200);
  await check(page, `${P} clearing the composer clears its box`, cleared, JSON.stringify((await agentState(page)).box));

  // Slash commands: list, tap, send.
  await h.type('/he');
  const sug = await waitFor(async () => { const l = await h.suggestLabels(); return l.some((x) => /^\/?help$/.test(x)) && l; }, 6000, 200);
  await check(page, `${P} /he suggests /help`, sug, JSON.stringify(await h.suggestLabels()));
  if (sug) {
    await page.locator('#chat-suggest .chat-suggest-label', { hasText: /^\/?help$/ }).first().tap();
    await sleep(600);
    await dbgRead(page, 'after /help tap');
    const v = await h.val();
    await check(page, `${P} tap fills /help`, /^\/help\s*$/.test(v), JSON.stringify(v));
    const box = await waitFor(async () => /^\/help\s*$/.test((await agentState(page)).box || '') && 'ok', 4000, 200);
    await check(page, `${P} /help is in its box`, box, JSON.stringify((await agentState(page)).box) + ' | ' + await tail(h, 8));
    await page.tap('.chat-send');
    const ran = await waitFor(async () => opts.helpRe.test(await h.all()) && 'ok', 8000, 300);
    await check(page, `${P} /help ran`, ran, await tail(h));
    await check(page, `${P} composer empty after send`, (await h.val()) === '', await h.val());
    await sleep(1200);
    await check(page, `${P} no stuck/unconfirmed send`,
      await page.evaluate(() => !document.querySelector('.chat-pending[data-state="stuck"], .chat-pending[data-state="slow"]')),
      await page.evaluate(() => [...document.querySelectorAll('.chat-pending')].map((e) => e.dataset.state + ':' + e.textContent).join(' | ')));
    await h.key('esc'); await sleep(800);
  }

  // The server's command list is this agent's.
  const cmds = await page.evaluate(async () => {
    const r = await fetch(`/api/chat/${currentSession}/${currentIndex}/commands?agent=${currentAgent().id}`);
    const j = await r.json();
    return { agent: j.agent, n: (j.commands || []).length };
  });
  await check(page, `${P} server command list is ${id}'s`, cmds.agent === id && cmds.n > 10, JSON.stringify(cmds));

  // @ file mention menu.
  if (opts.at) {
    await h.type(opts.atQuery || '@e2e/fix');
    const at = await waitFor(async () => { const l = await h.suggestLabels(); return l.length && l; }, 6000, 300);
    await dbgRead(page, 'after @e2e/fix');
    await check(page, `${P} @ file menu reaches the phone`, at && at.some((x) => (opts.atRe || /fixtures/).test(x)), JSON.stringify(await h.suggestLabels()) + ' | ' + await tail(h, 8));
    await clearComposer(page);
    await sleep(800);
    await h.key('esc'); await sleep(600);
  }

  if (opts.prompt) await opts.prompt(page, h, w, P);

  // Leave: the composer returns to the shell, bubbles go.
  await clearComposer(page); await sleep(500);
  await h.type(opts.quit);
  await sleep(500);
  await page.tap('.chat-send');
  const shell = await waitFor(async () => (await agentState(page)).kind === 'shell' && 'ok', 15000, 400);
  const s2 = await agentState(page);
  await check(page, `${P} after ${opts.quit} the composer is the shell's`, shell, JSON.stringify(s2) + ' | ' + await tail(h, 6));
  await check(page, `${P} bubbles gone after exit`, !s2.cc, JSON.stringify(s2.cc));
}

scenarios.agent_gemini = (page, h, w) => agentScenario(page, h, w, 'gemini', 'Gemini', {
  helpRe: /Basics|Commands:|\/about|Keyboard Shortcuts/i, at: true, quit: '/quit',
  // A real prompt (dummy key: Google answers "invalid key"): it gets there,
  // the error shows in the chat, and bubbles take over from its transcript.
  async prompt(page, h, w, P) {
    const both = async () => (await h.screen()) + '\n' + await page.evaluate(() => document.getElementById('cc-transcript').textContent);
    await h.type('say hi');
    await page.tap('.chat-send');
    const echoed = await waitFor(async () => /say hi/.test(await both()), 8000, 300);
    await check(page, `${P} prompt reached it`, echoed, await tail(h));
    const done = await waitFor(async () => /API key|api_key|INVALID|error/i.test(await both()) && 'ok', 30000, 500);
    await check(page, `${P} its error shows in the chat`, done, await tail(h));
    const cc = await waitFor(() => page.evaluate(() => ccMode()), 10000, 500);
    await check(page, `${P} bubble mode from its transcript`, cc, await page.evaluate(() => document.getElementById('cc-transcript').textContent.slice(0, 200)));
    if (cc) {
      const bub = await waitFor(() => page.evaluate(() => { const t = document.getElementById('cc-transcript').textContent; return /say hi/.test(t) && t; }), 6000, 200);
      await check(page, `${P} the prompt is a bubble`, bub, await page.evaluate(() => document.getElementById('cc-transcript').textContent.slice(0, 300)));
      if (process.env.E2E_DEBUG) console.log(await page.evaluate(async () => JSON.stringify((await (await fetch(`/api/chat/${currentSession}/${currentIndex}?offset=0`)).json()).events.slice(0, 6)).slice(0, 1500)));
    }
    await sleep(800);
  },
});
scenarios.agent_copilot = (page, h, w) => agentScenario(page, h, w, 'copilot', 'Copilot', {
  helpRe: /Global shortcuts|Commands|\/clear|Usage/i, at: true, quit: '/exit', atQuery: '@e2e',
});

// ---- OpenCode: a conversation, and what it asks (#188) ------------------------
const transcriptText = (page) => page.evaluate(() => document.getElementById('cc-transcript').textContent);
const cardSays = (page, re) => waitFor(async () => { const s = await agentState(page); return re.test(s.menu) && s.menu; }, 12000, 200);
const tapOption = (page, text) => page.locator('#cc-menu-opts button', { hasText: text }).first().tap();
async function say(page, h, text) { await clearComposer(page); await h.type(text); await sleep(400); await page.tap('.chat-send'); }

async function opencodeTalk(page, h, P) {
  await say(page, h, 'hello there');
  const cc = await waitFor(async () => /hello there[\s\S]*All done\. See README\.md/.test(await transcriptText(page)) && 'ok', 15000, 300);
  await check(page, `${P} the message and its answer are bubbles`, cc, (await transcriptText(page)).slice(0, 300) + ' | ' + await tail(h));
}
scenarios.agent_opencode = (page, h, w) => agentScenario(page, h, w, 'opencode', 'OpenCode', {
  helpRe: /Press ctrl\+p to see/i, quit: '/exit',
  async prompt(page, h, w, P) {
    await opencodeTalk(page, h, P);

    await say(page, h, 'run shell');
    const perm = await cardSays(page, /Permission required/);
    await check(page, `${P} a permission question is a card`, perm && /echo from-the-shell; exit 3 :: .*Allow once.*Always allow.*Reject/.test(perm), perm || await tail(h));
    if (perm) {
      const seen = await waitFor(async () => (await api('/api/windows')).find((x) => x.name === 'e2e-opencode' && x.status === 'asking'), 6000, 300);
      await check(page, `${P} the list has it asking, with the keys that answer`, seen && seen.ask && JSON.stringify(seen.ask.options.map((o) => o.seq)) === '["Enter","Right Enter","Escape"]', JSON.stringify(seen && seen.ask));
      await tapOption(page, 'Allow once');
      const ran = await waitFor(async () => /You answered: .*from-the-shell/.test(await transcriptText(page)) && 'ok', 12000, 300);
      await check(page, `${P} "Allow once" lets it run`, ran, await tail(h));
      await say(page, h, 'run shell again');
      const again = await cardSays(page, /Permission required/);
      await check(page, `${P} ... that once only: the next one asks again`, again, await tail(h));
      if (again) {
        await tapOption(page, 'Reject');
        await check(page, `${P} "Reject" closes it, nothing is run`, await waitFor(async () => !(await agentState(page)).menu && (await agentState(page)).box === '' && 'ok', 8000, 200), await tail(h));
      }
    }

    await say(page, h, 'please ask me');
    const q = await cardSays(page, /Tea or coffee/);
    await check(page, `${P} a question is a card`, q && /Tea.*Coffee/.test(q), q || await tail(h));
    if (q) {
      await tapOption(page, 'Coffee');
      await check(page, `${P} a tap answers it`, await waitFor(async () => /You answered: .*Coffee/.test(await transcriptText(page)) && 'ok', 12000, 300), await tail(h));
    }

    await say(page, h, 'two questions');
    if (await cardSays(page, /Tea or coffee/)) {
      await tapOption(page, 'Tea');
      const ticks = await cardSays(page, /Which parts/);
      await check(page, `${P} the next question follows`, ticks, await tail(h));
      if (ticks) {
        await tapOption(page, 'Plate');
        const on = await waitFor(async () => /\[✓\] Plate/.test(await h.screen()) && 'ok', 6000, 200);
        await check(page, `${P} a tap ticks a box`, on, await tail(h));
        const go = page.locator('#cc-menu button', { hasText: /^(Next|Submit)$/ }).first();
        await go.tap();
        const last = await cardSays(page, /Submit these answers/);
        await check(page, `${P} the last page sums up the answers`, last && /Tea/.test(last) && /Plate/.test(last), last || await tail(h));
        if (last) await tapOption(page, 'Submit');
        await check(page, `${P} and sends them`, await waitFor(async () => /You answered: .*Tea.*Plate/.test(await transcriptText(page)) && 'ok', 12000, 300), await tail(h));
      }
    } else await check(page, `${P} two questions: the first is a card`, false, await tail(h));

    await say(page, h, 'tick boxes');
    if (await cardSays(page, /Which parts/)) {
      await tapOption(page, 'Bracket');
      await waitFor(async () => /\[✓\] Bracket/.test(await h.screen()), 6000, 200);
      await page.locator('#cc-menu button', { hasText: /^Submit$/ }).first().tap();
      await check(page, `${P} one page of ticks is sent by one tap`, await waitFor(async () => /You answered: .*Which parts.*Bracket[^/]*$/.test(await transcriptText(page)) && 'ok', 12000, 300), await tail(h));
    } else await check(page, `${P} tick boxes are a card`, false, await tail(h));

    // Now that it has a database, a new window's session is chosen for it.
    w.oc2 = await newWindow('e2e-oc2', 'opencode');
    const at = await waitFor(async () => { const j = await api(`/api/chat/${S}/${w.oc2}`); return j.available && j; }, 5000, 300);
    await check(page, `${P} a second window has its own conversation from the start`, at && /^ses_/.test(at.sid) && at.events.length === 0, JSON.stringify(at));
  },
});

// What Antigravity opens under its box, which stays in view and empty: the keys
// go to a search field. A card, and nothing typed for it ends up in that field.
scenarios.agylists = async (page, h, w) => {
  const P = 'agylists:';
  if (WIN) return; // (it is known by its process)
  await freshWindow(page, h, w);
  await h.type(`${NODE('stand-ins/agy')} box`); await sendIt(page);
  const card = () => page.evaluate(() => {
    const el = (c) => document.querySelector(`#agent-picker .${c}`), up = (e) => !!e && e.getClientRects().length > 0;
    if (document.getElementById('agent-picker').hidden) return null;
    return {
      title: el('pk-title').textContent, find: up(el('pk-find')) ? el('pk-find').value : null, about: el('pk-about').textContent, step: up(el('pk-step')) ? el('pk-step').children[1].textContent : '',
      rows: [...document.querySelectorAll('#agent-picker .cc-opt')].map((b) => (b.getAttribute('aria-checked') === 'true' ? '>' : '') + b.querySelector('.cc-opt-label').textContent),
      levels: [...document.querySelectorAll('#agent-picker [data-level]')].filter(up).map((b) => (b.getAttribute('aria-checked') === 'true' ? '*' : '') + b.textContent),
      actions: [...document.querySelectorAll('#agent-picker .pk-end button')].map((b) => b.textContent), ph: document.getElementById('chat-input').placeholder,
    };
  });
  const is = (f, ms = 5000) => waitFor(async () => { const c = await card(); return c && f(c) && c; }, ms);
  const seen = async () => JSON.stringify([await card(), await tail(h, 12)]);
  const act = (t) => page.locator('#agent-picker .pk-end button', { hasText: new RegExp(`^${t}$`) }).tap();
  const gone = () => waitFor(async () => !(await card()) && page.evaluate(() => agentBoxVisible()), 5000);
  await waitFor(async () => (await agentState(page)).box === '', 8000, 200);

  await setText(page, '/model'); await sleep(500);
  await check(page, `${P} its keys are no commands`, await page.evaluate(() => !/navigate|to cancel/.test(document.getElementById('chat-suggest').textContent)), await page.evaluate(() => document.getElementById('chat-suggest').textContent));
  await sendIt(page);
  let c = await is((x) => x.title === 'Switch Model' && x.rows.length === 6);
  await check(page, `${P} /model is a card`, c && c.rows[0] === '>Gemini Helium' && c.find === '' && c.levels.join() === 'Low,Medium,*High,X-high' && c.actions.join() === 'Select,Close', await seen());
  if (!c) return;
  await sleep(2500);
  const idle = async () => !(await page.evaluate(() => { const e = document.getElementById('agent-status'); return !e.hidden && e.getClientRects().length > 0 && /Working/.test(e.textContent); })) && (await api('/api/windows')).find((x) => x.agent === 'agy').status !== 'working';
  await check(page, `${P} nobody says that it works`, await idle(), await page.evaluate(() => document.getElementById('agent-status').textContent));
  // (What went wrong: the next message was typed into the search field.)
  await setText(page, '/models'); await sendIt(page); await sleep(800);
  await check(page, `${P} a message stays in the message field`, (await h.val()) === '/models' && /Search:\s*$/m.test(await h.screen()), await seen());
  await clearComposer(page);
  await page.fill('#agent-picker .pk-find', 'neon');
  c = await is((x) => x.rows.join() === '>Gemini Neon');
  await check(page, `${P} the card's own field searches; a model that can't be had can't be chosen`, c && c.actions.join() === 'Close' && /^Paid plan/.test(c.about), await seen());
  await page.fill('#agent-picker .pk-find', 'zzz');
  await check(page, `${P} nothing found, and the field is still there`, await is((x) => !x.rows.length && x.find === 'zzz' && /No models match/.test(x.about)), await seen());
  await page.fill('#agent-picker .pk-find', '');
  await is((x) => x.rows.length === 6);
  await page.locator('#agent-picker .cc-opt', { hasText: 'Gemini Hydrogen' }).tap();
  await check(page, `${P} a tap only marks it, with its own effort`, await is((x) => x.rows[1] === '>Gemini Hydrogen' && x.levels.includes('*Medium')) && /· Gemini Helium · high/.test(await h.screen()), await seen());
  await page.locator('#agent-picker [data-level="xhigh"]').tap();
  await check(page, `${P} an effort past the edge of the screen can be had`, await is((x) => x.levels.join() === 'Low,Medium,High,*X-high') && /●━+(?:◉\s*▸?)?\s*$/m.test(await h.screen()), await seen());
  await act('Select');
  await check(page, `${P} Select takes it, and the box is back`, await gone() && /· Gemini Hydrogen · xhigh/.test(await h.screen()), await tail(h, 6));
  await setText(page, 'hello there'); await sleep(400); await sendIt(page);
  await check(page, `${P} the next message goes to the box`, await waitFor(async () => /sent=hello there/.test(await h.screen()), 5000), await tail(h, 8));

  await setText(page, '/config'); await sleep(400); await sendIt(page);
  c = await is((x) => x.title === 'Settings' && x.rows.length >= 6);
  await check(page, `${P} /config is one too, of settings that a tap opens`, c && c.actions.join() === 'Close' && !c.step && !c.about, await seen());
  await page.locator('#agent-picker .pk-more').tap();
  await check(page, `${P} the rest of a long list`, await is((x) => x.rows.length === 12 && /^>?Word Wrap$/.test(x.rows[11]), 15000), await seen());
  const at = () => page.evaluate(() => document.querySelector('#agent-picker .pk-body').scrollTop);
  await page.locator('#agent-picker .cc-opt', { hasText: 'Queued Messages' }).tap();
  const scrolled = await at();
  c = await is((x) => x.title === 'Queued Messages');
  // (What went wrong: no rows, and the whole list as small print.)
  await check(page, `${P} its values, and what the marked one does`, c && c.rows.join() === '>Queue,Steer' && c.find === null && c.about === 'What "Queue" does' && c.actions.join() === 'Save,Back', await seen());
  await page.locator('#agent-picker .cc-opt', { hasText: 'Steer' }).tap();
  await check(page, `${P} a tap only marks one`, await is((x) => x.rows.join() === 'Queue,>Steer' && x.about === 'What "Steer" does'), await seen());
  await act('Back');
  const value = (v) => page.evaluate(() => [...document.querySelectorAll('#agent-picker .cc-opt')].map((b) => b.textContent).find((t) => /^Queued/.test(t))).then((t) => t === `Queued Messages${v}`);
  await check(page, `${P} Back: nothing changed, and the list is where it was`, await is((x) => x.title === 'Settings' && x.rows.length === 12) && await value('Queue') && scrolled > 40 && Math.abs(await at() - scrolled) < 2, JSON.stringify([scrolled, await at(), await seen()]));
  await page.locator('#agent-picker .cc-opt', { hasText: 'Queued Messages' }).tap();
  await is((x) => x.title === 'Queued Messages');
  await page.locator('#agent-picker .cc-opt', { hasText: 'Steer' }).tap();
  await is((x) => x.rows.join() === 'Queue,>Steer');
  await act('Save');
  await check(page, `${P} Save: the list shows the new value`, await is((x) => x.title === 'Settings' && x.rows.length === 12) && await waitFor(() => value('Steer'), 3000), await seen());
  await page.fill('#agent-picker .pk-find', 'tips');
  await is((x) => x.rows.join() === '>Tips');
  await act('Close');
  await check(page, `${P} Close leaves, also out of a search`, await gone(), await seen());
};

// ---- typed at the prompt, not started by a button (#187, #188) ------------------
async function typedAgent(page, h, w, id, line, body) {
  const P = `typed ${id}:`;
  w[`typed_${id}`] = await newWindow(`e2e-typed-${id}`);
  await h.openWindow(`e2e-typed-${id}`);
  await waitFor(async () => (await agentState(page)).kind === 'shell', 10000, 200);
  await clearComposer(page);
  await h.type(line); await page.keyboard.press('Enter');
  const t0 = Date.now();
  const up = await waitFor(() => page.evaluate((id) => { const t = window.hbTui && hbTui(); return !!t && t.kind === 'agent' && t.agent === id && composerKind() === 'agent'; }, id), 25000, 200);
  await check(page, `${P} recognised, the composer is its own`, up, JSON.stringify(await page.evaluate(() => hbTui())) + ' | ' + await tail(h));
  if (up) console.log(`  ${id}: recognised ${Date.now() - t0}ms after Enter`);
  const listed = await waitFor(async () => (await api('/api/windows')).find((x) => x.name === `e2e-typed-${id}` && x.agent === id), 8000, 300);
  await check(page, `${P} the list names it`, listed, JSON.stringify((await api('/api/windows')).find((x) => x.name === `e2e-typed-${id}`)));
  await body(P);
  const back = await waitFor(async () => (await agentState(page)).kind === 'shell' && 'ok', 15000, 300);
  await check(page, `${P} closed, the composer is the shell's again`, back, JSON.stringify(await agentState(page)) + ' | ' + await tail(h, 5));
}
scenarios.agent_opencode_typed = (page, h, w) => typedAgent(page, h, w, 'opencode', OPENCODE, async (P) => {
  await waitFor(async () => (await agentState(page)).box === '', 15000, 200);
  await waitFor(async () => /Mock Model/.test(await h.screen()), 10000, 200); // (before that a message opens its list of providers)
  await opencodeTalk(page, h, P);
  await say(page, h, '/exit');
});
// The first start of agy, which for many is on the phone: its pages as cards.
// (e2e/stand-ins/agy: no account, and nobody's consent is given.)
scenarios.setup = async (page, h, w) => {
  const P = 'setup:';
  if (WIN) return; // (it is known by its process)
  await freshWindow(page, h, w);
  await h.type(NODE('stand-ins/agy')); await sendIt(page);
  const card = () => page.evaluate(() => ({
    q: document.getElementById('cc-menu').hidden ? '' : document.getElementById('cc-menu-q').textContent,
    note: document.getElementById('cc-menu-note').hidden ? '' : document.getElementById('cc-menu-note').textContent,
    opts: [...document.querySelectorAll('#cc-menu-opts .cc-opt-label')].map((b) => b.textContent),
    links: [...document.querySelectorAll('#cc-menu-opts a')].map((a) => a.href),
    ticked: [...document.querySelectorAll('#cc-menu-opts [role="checkbox"]')].map((b) => b.getAttribute('aria-checked')).join(),
    ph: document.getElementById('chat-input').placeholder, empty: document.getElementById('cc-transcript').dataset.empty,
    link: !document.getElementById('cc-attach-btn').hidden,
  }));
  const asks = (re) => waitFor(async () => { const c = await card(); return re.test(c.q) && c; }, 8000);
  const seen = async () => JSON.stringify(await card());
  let c = await asks(/^Select login method/);
  if (c && /^1/.test(c.opts[0])) c = await waitFor(async () => { const x = await card(); return !/^1/.test(x.opts[0]) && x; }, 4000); // (known to be agy a moment later)
  await check(page, `${P} signing in is a choice of two`, c && c.opts.join() === 'Continue with Google,Use enterprise SSO', await seen());
  if (!c) return;
  await check(page, `${P} it isn't called ready before it is`, await waitFor(async () => { const x = await card(); return /^Setting up Antigravity/.test(x.empty) && !x.link; }, 4000), await seen());
  const listed = (await api('/api/windows')).find((x) => x.agent === 'agy');
  await check(page, `${P} the list doesn't offer numbers that do nothing`, await waitFor(async () => { const x = (await api('/api/windows')).find((y) => y.agent === 'agy' && y.ask); return x && x.ask.nav; }, 6000, 300), JSON.stringify(listed));

  await tapOption(page, 'Use enterprise SSO');
  c = await asks(/^Sign in with your company/);
  await check(page, `${P} SSO asks for the address`, c && c.ph === 'Paste the URL here', await seen());
  await tapOption(page, 'Back');
  await asks(/^Select login method/);
  await tapOption(page, 'Continue with Google');
  c = await asks(/^Sign in with Google/);
  await check(page, `${P} the sign-in page opens by one tap, its address whole`, c && c.links.length === 1 && /^https:\/\/accounts\.google\.com\/.*&state=stand-in$/.test(c.links[0]) && c.ph === 'Paste the code here', await seen());
  await sleep(1500); // (the sign-in card would be there by now)
  await check(page, `${P} ... and only there: no second card for the same page`, await page.evaluate(() => !document.getElementById('signin-card').offsetParent), JSON.stringify(await page.evaluate(() => document.getElementById('signin-card').innerText)));
  await setText(page, 'wrong'); await sendIt(page);
  c = await asks(/^Signing in did not work/);
  await check(page, `${P} a wrong code: what is wrong, and a way back`, c && /invalid_grant/.test(c.note), await seen());
  await tapOption(page, 'Try again');
  await asks(/^Select login method/);
  await tapOption(page, 'Continue with Google');
  await asks(/^Sign in with Google/);
  await setText(page, 'abc-123'); await sendIt(page);
  c = await asks(/^Choose your color scheme/);
  await check(page, `${P} the code is sent; the colors follow, and what they are for`, c && c.opts.length > 2 && c.opts[0] === 'terminal' && /terminal/.test(c.note), await seen());
  if (!c) return;
  await check(page, `${P} and the keyboard makes room for them`, (await h.focused()) !== 'chat-input', await h.focused());
  for (let i = 0; i < 6 && !(await card()).opts.includes('tokyo night'); i++) { await tapOption(page, 'Show more'); await sleep(700); }
  await page.locator('#cc-menu-opts button', { hasText: /^tokyo night$/ }).tap();

  c = await asks(/^Terms of Service/);
  await check(page, `${P} the terms: the notice is in the card, nothing is ticked`, c && /security risks.*monitor and verify/.test(c.note) && /^(false)?$/.test(c.ticked), await seen());
  // On a short screen the page comes in parts; its end before "Done".
  const readOn = async (until) => { for (let i = 0; i < 8 && !(await until()); i++) { await page.locator('#cc-menu-opts button', { hasText: /^(Read on|Show the)/ }).first().tap(); await sleep(700); } };
  await readOn(async () => (await card()).opts.includes('Done'));
  c = await card();
  await check(page, `${P} and both links, before "Done"`, c.links.join() === 'https://antigravity.google/terms,https://policies.google.com/privacy' && c.opts.includes('Done'), await seen());
  const boxed = () => readOn(async () => (await card()).ticked !== '');
  await boxed();
  if (!c) return;
  await tapOption(page, 'Yes, I agree');
  await check(page, `${P} a tap ticks the box and stays on the page`, await waitFor(async () => (await card()).ticked === 'true', 5000), await seen());
  await tapOption(page, 'Previous');
  c = await asks(/^Choose your color scheme/);
  await check(page, `${P} Previous goes back`, c, await seen());
  for (let i = 0; i < 6 && !(await card()).opts.includes('dark'); i++) { await page.locator('#cc-menu-opts button', { hasText: /^Show (more|earlier)/ }).first().tap(); await sleep(700); }
  await page.locator('#cc-menu-opts button', { hasText: /^dark$/ }).tap();
  await asks(/^Terms of Service/);
  await boxed();
  await tapOption(page, 'Yes, I agree');
  await check(page, `${P} and it can be taken out again`, await waitFor(async () => (await card()).ticked === 'false', 5000), await seen());
  await readOn(async () => (await card()).opts.includes('Done'));
  await tapOption(page, 'Done');
  await check(page, `${P} it was told what was tapped, no more`, await waitFor(async () => /colour=dark code=abc-123 sso= shares=false/.test((await h.screen()).replace(/\n/g, '')), 6000), await tail(h, 6));
  await check(page, `${P} then it is ready`, await waitFor(async () => { const x = await card(); return !x.q && /is ready/.test(x.empty); }, 5000), await seen());
  await h.key('ctrl-c');
};
scenarios.agent_agy_typed = (page, h, w) => typedAgent(page, h, w, 'agy', withEnv('HOME', path.join(OUT, `agy-${process.pid}`), 'agy'), async (P) => {
  await sleep(3000);
  if (process.env.E2E_DEBUG) console.log(await h.screen());
  await h.key('ctrl-c'); await sleep(400); await h.key('ctrl-c'); await sleep(400); await h.key('ctrl-c');
});

// ---- a custom agent, from config only (#144) ---------------------------------
// e2e/fake-repl-agent.js is described in OUT/agents.json (a bare "> " line,
// three commands): no adapter in the source.
scenarios.custom_agent = async (page, h) => {
  const P = 'custom:';
  await h.openWindow('e2e-fakerepl');
  const st0 = await waitFor(async () => { const s = await agentState(page); return s.box === '' && s.kind === 'agent' && s; }, 15000, 300);
  const st = st0 || await agentState(page);
  await check(page, `${P} detected from its launch, empty line read`, st.kind === 'agent' && st.id === 'fakerepl' && st.box === '', JSON.stringify(st) + ' | ' + await tail(h, 4));
  // The placeholder follows on the next render.
  const ph = await waitFor(async () => { const v = (await agentState(page)).ph; return /FakeREPL/.test(v) && v; }, 3000, 100);
  await check(page, `${P} placeholder names it`, ph, (await agentState(page)).ph);
  await check(page, `${P} offered as a New window tool`, await page.evaluate(() => (serverTools || []).some((t) => t.id === 'fakerepl' && t.label === 'FakeREPL')));
  await h.type('hello wor');
  const linked = await waitFor(async () => (await agentState(page)).box === 'hello wor' && 'ok', 5000, 200);
  await check(page, `${P} typing mirrors into its line`, linked, JSON.stringify((await agentState(page)).box) + ' | ' + await tail(h, 3));
  await clearComposer(page);
  const cleared = await waitFor(async () => (await agentState(page)).box === '' && 'ok', 5000, 200);
  await check(page, `${P} clearing the composer clears it`, cleared, JSON.stringify((await agentState(page)).box));

  // Its configured commands are the suggestions.
  await h.type('/he');
  const sug = await waitFor(async () => { const l = await h.suggestLabels(); return l.includes('/help') && l; }, 6000, 200);
  await check(page, `${P} /he suggests /help (from the config)`, sug, JSON.stringify(await h.suggestLabels()));
  if (sug) {
    await page.locator('#chat-suggest .chat-suggest-label', { hasText: /^\/help$/ }).first().tap();
    await sleep(500);
    await check(page, `${P} tap fills /help`, /^\/help\s*$/.test(await h.val()), JSON.stringify(await h.val()));
    await page.tap('.chat-send');
    const ran = await waitFor(async () => /FakeREPL commands/.test(await h.screen()) && 'ok', 6000, 200);
    await check(page, `${P} /help ran`, ran, await tail(h));
  }

  // A numbered choice becomes a card; tapping answers it.
  await clearComposer(page);
  await h.type('/pick'); await sleep(300); await page.tap('.chat-send');
  const card = await waitFor(async () => { const s = await agentState(page); return /Beta/.test(s.menu) && s.menu; }, 6000, 200);
  await check(page, `${P} numbered choice is a card`, card && /^Which one\?/.test(card), card || await tail(h));
  if (card) {
    await page.locator('#cc-menu-opts button', { hasText: 'Beta' }).tap();
    const picked = await waitFor(async () => /picked Beta/.test(await h.screen()) && 'ok', 6000, 200);
    await check(page, `${P} tapping the option answers it`, picked, await tail(h));
  }

  // Its working line is read while it thinks.
  await clearComposer(page);
  await h.type('think about it'); await sleep(300); await page.tap('.chat-send');
  const busy = await waitFor(() => page.evaluate(() => {
    const t = nativeTerm.term, b = t.buffer.active, lines = [];
    for (let y = 0; y < t.rows; y++) lines.push(b.getLine(b.baseY + y).translateToString(true));
    return currentAgent().findWorking(lines);
  }), 4000, 100);
  await check(page, `${P} working line read`, /Thinking/.test(busy || ''), JSON.stringify(busy));
  await waitFor(async () => /You said: think about it/.test(await h.screen()) && 'ok', 6000, 200);

  await clearComposer(page);
  await h.type('/quit'); await sleep(300); await page.tap('.chat-send');
  const shell = await waitFor(async () => (await agentState(page)).kind === 'shell' && 'ok', 15000, 400);
  await check(page, `${P} after /quit the composer is the shell's`, shell, JSON.stringify(await agentState(page)) + ' | ' + await tail(h, 4));
};

// ---- links: checked paths, line ranges, actions, HTML preview (#144) --------
scenarios.links = async (page, h, w) => {
  const P = 'links:';
  await h.openWindow('e2e-links');
  await h.type('cat e2e/fixtures/links.txt');
  await page.keyboard.press('Enter');
  const sel = (p) => `#chat-scroll .file-link[data-path=${JSON.stringify(p)}]`; // a backslash is an escape in a selector
  const okOf = (p) => page.evaluate((s) => { const a = [...document.querySelectorAll(s)].pop(); return a ? (a.dataset.ok || 'pending') : 'none'; }, sel(p));
  const real = await waitFor(async () => (await okOf('lib/netguard.js:327-331')) === '1' && 'ok', 8000, 150);
  await check(page, `${P} a real path is checked and linked`, real, await okOf('lib/netguard.js:327-331'));
  await check(page, `${P} a missing path stays plain`, (await okOf('docs/does-not-exist.md')) === '0', await okOf('docs/does-not-exist.md'));
  await check(page, `${P} the HTML file is linked as a page`,
    await page.evaluate((s) => { const a = [...document.querySelectorAll(s)].pop(); return a && a.dataset.kind === 'html'; }, sel('e2e/fixtures/preview/index.html')));
  const webs = await page.$$eval('#chat-scroll .web-link', (e) => e.map((a) => a.href));
  await check(page, `${P} web links`, webs.includes('https://example.com/docs') && webs.includes('http://localhost:5173/'), JSON.stringify(webs));

  // Tap a path with a line range: the code view, those lines marked.
  await page.locator(sel('lib/netguard.js:327-331')).last().tap();
  const hl = await waitFor(() => page.evaluate(() => { const m = document.querySelector('#fb-codeview:not([hidden]) mark.fb-hl'); return m && m.textContent; }), 6000, 150);
  await check(page, `${P} the code view is on screen`, await page.evaluate(() => document.getElementById('fb-codeview').getBoundingClientRect().height > 200),
    await page.evaluate(() => JSON.stringify(document.getElementById('fb-codeview').getBoundingClientRect())));
  await check(page, `${P} tap opens the code at the range, marked`, hl && /function requestAllowed/.test(hl) && hl.split('\n').filter(Boolean).length === 5, JSON.stringify(hl));
  await page.evaluate(() => closeCodeView());

  // The missing one does nothing.
  await page.locator(sel('docs/does-not-exist.md')).last().tap({ force: true }); // aria-disabled: force the tap
  await sleep(500);
  await check(page, `${P} tapping a missing path opens nothing`, await page.evaluate(() => document.getElementById('fb-codeview').hidden && !document.querySelector('.toast')),
    await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ')));

  // localhost: a toast, no navigation.
  await page.locator('#chat-scroll .web-link[href="http://localhost:5173/"]').last().tap();
  const toast = await waitFor(() => page.evaluate(() => { const t = [...document.querySelectorAll('.toast')].pop(); return t && t.textContent; }), 3000, 100);
  await check(page, `${P} a localhost link says it's on the machine`, toast && /runs on the machine/.test(toast), toast);

  // Long-press: the actions sheet; Mention in message.
  const longPress = (s) => page.evaluate(async (s) => {
    const a = [...document.querySelectorAll(s)].pop();
    const r = a.getBoundingClientRect();
    const o = { bubbles: true, clientX: r.left + 4, clientY: r.top + 4, pointerId: 7, pointerType: 'touch', isPrimary: true };
    a.dispatchEvent(new PointerEvent('pointerdown', o));
    await new Promise((res) => setTimeout(res, 650));
    a.dispatchEvent(new PointerEvent('pointerup', o));
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: o.clientX, clientY: o.clientY, detail: 1 }));
  }, s);
  await longPress(sel('lib/netguard.js:327-331'));
  const acts = await waitFor(() => page.evaluate(() => {
    const m = document.getElementById('path-actions-modal');
    return m.classList.contains('open') && [...document.querySelectorAll('#path-actions-links button')].map((b) => b.textContent);
  }), 4000, 100);
  await check(page, `${P} long-press offers the link's actions`, acts && acts[0] === 'Open at lines 327–331' && acts.includes('View changes') && acts.includes('Show in folder') && acts.includes('Mention in message'), JSON.stringify(acts));
  if (process.env.E2E_DEBUG) await page.screenshot({ path: path.join(OUT, 'links-sheet.png') });
  await check(page, `${P} ...and the code view did not open too`, await page.evaluate(() => document.getElementById('fb-codeview').hidden));
  if (acts) {
    await page.locator('#path-actions-links button', { hasText: 'Mention in message' }).click();
    await sleep(300);
    await check(page, `${P} mention puts the path in the message`, /lib\/netguard\.js\s*$/.test(await h.val()), JSON.stringify(await h.val()));
    await page.fill('#chat-input', ''); await page.dispatchEvent('#chat-input', 'input');
  }

  // HTML preview: renders with its CSS, module script and data; shut out of
  // the app.
  await sleep(400);
  await page.locator(sel('e2e/fixtures/preview/index.html')).last().tap();
  await check(page, `${P} the preview is on screen`, await waitFor(() => page.evaluate(() => document.getElementById('fb-htmlview').getBoundingClientRect().height > 200), 6000, 150));
  await page.waitForSelector('#fb-htmlview:not([hidden])', { timeout: 6000 });
  const frameOf = async () => page.frames().find((f) => /\/preview\/[A-Za-z0-9_-]{32}\/e2e\/fixtures\/preview\/index\.html$/.test(f.url()));
  const fr = await waitFor(frameOf, 6000, 150);
  await check(page, `${P} preview frame loads the page`, !!fr, JSON.stringify(page.frames().map((f) => f.url())));
  if (fr) {
    const got = await waitFor(async () => {
      const v = await fr.evaluate(() => ({
        t: document.getElementById('t').textContent, data: document.getElementById('data').textContent,
        api: document.getElementById('api').textContent, store: document.getElementById('store').textContent,
        color: getComputedStyle(document.querySelector('h1')).color, origin: self.origin,
      })).catch(() => null);
      return v && v.data !== '-' && v.api !== '-' && v;
    }, 6000, 200);
    await check(page, `${P} its module script ran`, got && got.t === 'module ran', JSON.stringify(got));
    await check(page, `${P} its CSS applied`, got && got.color === 'rgb(200, 30, 30)', got && got.color);
    await check(page, `${P} it can fetch its own files`, got && got.data === 'data loaded', got && got.data);
    await check(page, `${P} it can't reach the app's API`, got && got.api !== 'api status 200', got && got.api);
    await check(page, `${P} it runs in an opaque origin, no storage`, got && got.origin === 'null' && got.store === 'storage blocked', JSON.stringify(got && [got.origin, got.store]));
  }
  // The token alone, without the app: a stranger's sandboxed page still needs it.
  const bad = await page.evaluate(() => fetch('/preview/' + 'x'.repeat(32) + '/e2e/fixtures/preview/index.html').then((r) => r.status));
  await check(page, `${P} an unknown preview token is refused`, bad === 404, bad);
  const traversal = await page.evaluate(() => {
    const u = htmlView.url.replace(/e2e\/fixtures\/preview\/index\.html$/, '..%2F..%2F..%2Fetc%2Fpasswd');
    return fetch(u).then((r) => r.status);
  });
  await check(page, `${P} the preview can't leave its folder`, traversal === 404, traversal);
  if (process.env.E2E_DEBUG) await page.screenshot({ path: path.join(OUT, 'links-preview.png') });
  await page.click('#fb-htmlview-desk');
  await check(page, `${P} desktop width lays out at 1280 and scales`, await page.evaluate(() => document.getElementById('fb-htmlview-frame').style.width === '1280px'));
  await page.evaluate(() => closeHtmlView());
};

// ---- files an agent mentions: folders, names from elsewhere, outside files,
// the raw terminal, cards -----------------------------------------------------
// A project of its own. What the agent said comes from this file (page.route on
// /api/chat); that the server says the same of real transcripts is tested in
// lib/file-refs.integration.test.js.
function linksProject() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(OUT, 'files-')));
  const proj = path.join(root, 'proj');
  const put = (rel, data) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
  const fixture = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n));
  const stl = fixture('part.stl');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
  for (const n of ['hw/cad/exports/bracket.stl', 'hw/cad/plate.stl', 'hw/cad/bracket v2.stl', 'x/part.stl', 'y/part.stl']) put(`proj/${n}`, stl);
  put('proj/hw/pcb/board.kicad_pcb', fixture('board.kicad_pcb'));
  for (const n of ['a', 'b', 'c']) put(`proj/hw/cad/exports/${n}.png`, png);
  put('proj/hw/fw/main.c', 'int main(void) { return 0; }\n');
  put('proj/notes.md', '# Notes\n');
  const outside = put('scratch/b.stl', stl);
  put('scratch/other.txt', 'not asked for\n');
  put('proj/say.txt', [
    'Files are in hw/cad/exports/ now', 'wrote hw/cad/bracket v2.stl today', 'one of part.stl here', `see ${outside}`, 'gone: hw/cad/none.stl', '',
  ].join('\n'));
  // What programs print as a link of their own: \e]8;;address\a text \e]8;;\a
  put('proj/osc.txt', `\x1b]8;;file://${proj}/hw/cad/plate.stl\x07the plate\x1b]8;;\x07 and \x1b]8;;https://example.com/spec\x07the spec\x1b]8;;\x07\n`);
  put('proj/mouse-on.txt', '\x1b[?1000h\x1b[?1006h');
  put('proj/mouse-off.txt', '\x1b[?1006l\x1b[?1000l');
  return { root, proj, outside };
}
async function filesWindow(name, cwd) {
  const r = await api(`/api/session/${S}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool: 'shell', name, cwd }) });
  await sleep(1200);
  return r.index;
}
const modelOpen = (page) => page.evaluate(() => {
  const el = [...document.querySelectorAll('.fb-overlay-name')].find((e) => e.offsetParent);
  return el ? { name: el.textContent, dir: el.dataset.dir ? el.title.replace(/[\\/][^\\/]*$/, '') : '', short: el.dataset.dir } : null;
});
const sheetText = (page) => page.evaluate(() => {
  const m = document.getElementById('path-actions-modal');
  return m.classList.contains('open') ? { title: document.getElementById('path-actions-title').textContent, text: document.getElementById('path-actions-path').textContent, buttons: [...m.querySelectorAll('#path-actions-links button')].map((b) => b.textContent) } : null;
});

scenarios.links_files = async (page, h) => {
  const P = 'files:';
  const { proj, outside } = linksProject();
  const i = await filesWindow('e2e-files', proj);
  await h.openWindow('e2e-files');
  await paste(i, WIN ? 'clear; cat say.txt,osc.txt' : 'clear; cat say.txt osc.txt');
  const link = (p) => page.locator(`#chat-live .file-link[data-path=${JSON.stringify(p)}], #chat-history .file-link[data-path=${JSON.stringify(p)}]`).last();
  const okOf = (p) => page.evaluate((q) => { const a = [...document.querySelectorAll('#chat-scroll .file-link')].filter((e) => e.dataset.path === q).pop(); return a ? a.dataset.ok || 'pending' : 'none'; }, p);
  const linked = (p) => waitFor(async () => (await okOf(p)) === '1', 9000, 150);
  const back = async () => { await page.goBack(); await sleep(500); };

  await check(page, `${P} a folder is a link`, await linked('hw/cad/exports/'), await okOf('hw/cad/exports/'));
  await check(page, `${P} a name with a space is one link`, await linked('hw/cad/bracket v2.stl') && await page.evaluate(() => ![...document.querySelectorAll('#chat-scroll .file-link[data-ok="1"]')].some((a) => a.textContent === 'v2.stl')), await okOf('hw/cad/bracket v2.stl'));
  await check(page, `${P} a file outside the project is a link`, await linked(outside), await okOf(outside));
  await check(page, `${P} a missing file is not`, await waitFor(async () => (await okOf('hw/cad/none.stl')) === '0', 5000, 150), await okOf('hw/cad/none.stl'));

  await link('hw/cad/exports/').tap();
  const listed = await waitFor(() => page.evaluate(() => document.getElementById('files-view').classList.contains('active') && /bracket\.stl/.test(document.getElementById('files-view').textContent)), 8000, 150);
  await check(page, `${P} a folder opens in the file browser`, listed);
  await page.evaluate(() => closeFiles()); await sleep(400);

  // Two places have a part.stl: the person says which.
  await link('part.stl').tap();
  const which = await waitFor(() => sheetText(page), 6000, 100);
  await check(page, `${P} several files of that name: a chooser with full paths`, which && which.buttons.includes(path.join(proj, 'x', 'part.stl')) && which.buttons.includes(path.join(proj, 'y', 'part.stl')), JSON.stringify(which));
  if (which) await page.locator('#path-actions-links button', { hasText: path.join(proj, 'y', 'part.stl') }).click();
  const part = await waitFor(async () => { const m = await modelOpen(page); return m && m.dir && m; }, 10000, 150);
  await check(page, `${P} the viewer says which one it is`, part && part.name === 'part.stl' && part.dir === path.join(proj, 'y') && part.short.replace(/\\/g, '/') === '…/proj/y', JSON.stringify(part));
  await back();

  // Outside the project: asked first, then that file and no other.
  await link(outside).tap();
  let ask = await waitFor(() => sheetText(page), 6000, 100);
  await check(page, `${P} an outside file is asked about`, ask && ask.text === `This file is outside the project: ${outside}. Open it?` && ask.buttons.join() === 'Open,Cancel' && await page.evaluate(() => !document.getElementById('path-actions-default').offsetParent), JSON.stringify(ask));
  await page.screenshot({ path: path.join(OUT, 'files-outside.png') });
  await page.locator('#path-actions-links button', { hasText: 'Cancel' }).click();
  await sleep(500);
  await check(page, `${P} Cancel opens nothing`, !(await sheetText(page)) && !(await modelOpen(page)));
  await link(outside).tap();
  ask = await waitFor(() => sheetText(page), 6000, 100);
  const got = page.waitForResponse((r) => /\/raw\?/.test(r.url()) && /grant/.test(r.url()), { timeout: 10000 }).catch(() => null);
  await page.locator('#path-actions-links button', { hasText: 'Open' }).click();
  const raw = await got;
  await check(page, `${P} Open shows it`, raw && raw.status() === 200 && !!(await waitFor(() => modelOpen(page), 8000, 150)), raw && raw.status());
  if (raw) {
    const other = await page.evaluate((u) => fetch(u.replace(/path=[^&]*/, 'path=other.txt')).then((r) => r.status), raw.url());
    await check(page, `${P} ...and not the file next to it`, other === 403 || other === 404, other);
  }
  await back();

  // Links that a program marks itself.
  const osc = await page.evaluate(() => {
    const a = [...document.querySelectorAll('#chat-scroll a')];
    const f = a.filter((x) => x.textContent === 'the plate').pop(), w = a.filter((x) => x.textContent === 'the spec').pop();
    return [f && f.dataset.path, w && w.href];
  });
  await check(page, `${P} links printed as such (OSC 8)`, osc[0] === `file://${proj}/hw/cad/plate.stl` && osc[1] === 'https://example.com/spec', JSON.stringify(osc));

  // ---- the raw terminal, by touch
  await page.evaluate(() => toggleChatView());
  await sleep(700);
  const lines = await waitFor(() => page.evaluate(() => {
    const t = nativeTerm.links; if (!t) return null;
    const want = t.boxes.map((b) => b.link.path || b.link.url);
    return want.length >= 6 && document.querySelectorAll('#term-links i').length === t.boxes.length && want;
  }), 9000, 200);
  await check(page, `${P} terminal: links are underlined on a touch screen`, lines && lines.includes('hw/cad/exports/') && lines.includes('hw/cad/bracket v2.stl') && lines.includes(outside) && !lines.includes('hw/cad/none.stl'),
    JSON.stringify(await page.evaluate(() => { // the links, and the rows as the terminal holds them (+ goes on from the one above)
      const t = nativeTerm.links, b = nativeTerm.term.buffer.active;
      return { links: t && t.boxes.map((x) => x.link), rows: Array.from({ length: nativeTerm.term.rows }, (_, y) => b.getLine(b.viewportY + y)).map((l) => l && (l.isWrapped ? '+' : ' ') + l.translateToString(true)).filter((x) => x && x.trim()) };
    })));
  await page.screenshot({ path: path.join(OUT, 'files-terminal.png') });
  const boxOf = (p) => page.evaluate((q) => { const b = nativeTerm.links.boxes.find((x) => (x.link.path || x.link.url) === q); return b && { x: b.left + b.width / 2, y: b.top + b.height / 2 }; }, p);
  const at = await boxOf('hw/cad/bracket v2.stl');
  if (at) await page.touchscreen.tap(at.x, at.y);
  const m = await waitFor(async () => { const o = await modelOpen(page); return o && o.dir && o; }, 9000, 150);
  await check(page, `${P} terminal: a tap opens it`, m && m.name === 'bracket v2.stl', JSON.stringify(m));
  await page.screenshot({ path: path.join(OUT, 'files-viewer.png') });
  await back();
  await page.evaluate(() => nativeTerm.term.blur());
  const empty = await page.evaluate(() => { const r = document.querySelector('#terminal-native .xterm-screen').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.bottom - 60 }; });
  await page.touchscreen.tap(empty.x, empty.y);
  await sleep(300);
  await check(page, `${P} terminal: a tap elsewhere types as before`, !(await modelOpen(page)) && await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('xterm-helper-textarea')));
  // Holding still on a link selects text, as anywhere.
  if (at) {
    const o = await boxOf('hw/cad/bracket v2.stl') || at;
    await page.evaluate(async ({ x, y }) => {
      const el = document.getElementById('touch-overlay');
      const t = new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
      el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [t], changedTouches: [t] }));
      await new Promise((r) => setTimeout(r, 650));
      el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [t] }));
    }, o);
    const grab = await waitFor(() => page.evaluate(() => backStack.some((e) => e.name === 'grab')), 4000, 100);
    await sleep(600);
    await check(page, `${P} terminal: holding on a link still selects text`, grab && await page.evaluate(() => backStack[backStack.length - 1].name === 'grab'), await page.evaluate(() => JSON.stringify(backStack.map((e) => e.name))));
    await back();
  }
  await page.evaluate(() => { if (!chatActive()) toggleChatView(); });

  // ---- by mouse, on a desktop
  const ctx = await page.context().browser().newContext({ viewport: { width: 1200, height: 800 } });
  const d = await ctx.newPage();
  await d.addInitScript(() => { try { localStorage.setItem('hb.chatView', '0'); } catch (_) {} });
  await d.goto(`${BASE}/?s=${S}&i=${i}`);
  await waitFor(() => d.evaluate(() => !!(nativeTerm.term && nativeTerm.links && nativeTerm.ws && nativeTerm.ws.readyState === 1)), 15000, 200);
  await sleep(1500);
  const cell = (text) => d.evaluate((q) => {
    const t = nativeTerm.term, b = t.buffer.active, r = document.querySelector('#terminal-native .xterm-screen').getBoundingClientRect();
    for (let y = t.rows - 1; y >= 0; y--) {
      const x = b.getLine(b.viewportY + y).translateToString(true).indexOf(q);
      if (x >= 0) return { x: r.left + (x + 1.5) * r.width / t.cols, y: r.top + (y + 0.5) * r.height / t.rows };
    }
    return null;
  }, text);
  const hover = async (text) => { const c = await cell(text); if (!c) return null; await d.mouse.move(c.x, c.y - 40); await d.mouse.move(c.x, c.y, { steps: 3 }); await waitFor(() => d.evaluate(() => !!document.querySelector('#terminal-native .xterm-cursor-pointer')), 5000, 100); return c; };
  const pointer = () => d.evaluate(() => !!document.querySelector('#terminal-native .xterm-cursor-pointer'));
  await d.bringToFront();
  // tmux and bash together lose the lines above a prompt that was wrapped when
  // the terminal gets wider (docs/terminals.md, "Several devices").
  if (ENGINE === 'tmux') { await paste(i, 'clear; cat say.txt osc.txt'); await sleep(1200); }
  const c1 = await hover('hw/cad/bracket v2.stl');
  await check(d, `${P} desktop: a link under the mouse`, c1 && await pointer());
  await d.screenshot({ path: path.join(OUT, 'files-desktop.png') });
  if (c1) await d.mouse.click(c1.x, c1.y);
  const dm = await waitFor(async () => { const o = await modelOpen(d); return o && o.dir && o; }, 9000, 150);
  await check(d, `${P} desktop: a click opens it`, dm && dm.name === 'bracket v2.stl', JSON.stringify(dm));
  await d.goBack(); await sleep(500);
  await check(d, `${P} desktop: a missing file is no link`, await (async () => { const c = await cell('hw/cad/none.stl'); await d.mouse.move(c.x, c.y - 200); await d.mouse.move(c.x, c.y); await sleep(1500); return !(await pointer()); })());
  // Selecting text that starts on a link does not open it.
  const c2 = await cell('hw/cad/exports/');
  await d.mouse.move(c2.x, c2.y); await d.mouse.down(); await d.mouse.move(c2.x + 90, c2.y, { steps: 5 }); await d.mouse.up(); await sleep(700);
  await check(d, `${P} desktop: selecting on a link selects`, await d.evaluate(() => nativeTerm.term.hasSelection() && !document.getElementById('files-view').classList.contains('active')));
  await d.evaluate(() => nativeTerm.term.clearSelection());
  // OSC 8 in the terminal itself.
  await paste(i, 'clear; cat osc.txt');
  await sleep(1500); // the first screen had it too
  const c3 = await hover('the plate');
  if (c3) await d.mouse.click(c3.x, c3.y);
  const dp = await waitFor(async () => { const o = await modelOpen(d); return o && o.dir && o; }, 9000, 150);
  await check(d, `${P} desktop: a printed link (OSC 8) opens`, dp && dp.name === 'plate.stl', JSON.stringify(dp));
  await d.goBack(); await sleep(500);
  // A program that reads the mouse gets the click; with Ctrl it is ours.
  await paste(i, 'clear; cat say.txt; cat mouse-on.txt; sleep 25; cat mouse-off.txt');
  const mouseOn = await waitFor(() => d.evaluate(() => nativeTerm.term.modes.mouseTrackingMode !== 'none'), 6000, 150);
  const c4 = await hover('hw/cad/bracket v2.stl');
  if (c4) await d.mouse.click(c4.x, c4.y);
  await sleep(1200);
  await check(d, `${P} desktop: a click belongs to a program that reads the mouse`, mouseOn && c4 && !(await modelOpen(d)), `${mouseOn}`);
  if (c4) { await d.keyboard.down('Control'); await hover('hw/cad/bracket v2.stl'); await d.mouse.click(c4.x, c4.y); await d.keyboard.up('Control'); }
  await check(d, `${P} desktop: with Ctrl it opens`, !!(await waitFor(() => modelOpen(d), 8000, 150)));
  await ctx.close();
};

// The conversation: labels, code, tool calls, cards, and coming back to it.
scenarios.links_cards = async (page, h) => {
  const P = 'cards:';
  const { proj } = linksProject();
  await filesWindow('e2e-cards', proj);
  const cad = path.join(proj, 'hw/cad');
  let n = 0;
  const say = (text, more = {}) => ({ k: 'text', id: `t${n++}`, cwd: cad, text, ...more });
  const talk = [];
  for (let k = 0; k < 40; k++) talk.push({ k: 'user', id: `u${k}`, text: `Question ${k}` }, say(`Answer ${k}. ${'Some words about it. '.repeat(12)}`));
  talk.push({ k: 'user', id: 'q', text: 'Export it' },
    { k: 'tool', id: 'c1', cwd: proj, near: ['x'], name: 'Bash', summary: 'openscad -o hw/cad/plate.stl', detail: 'openscad -o hw/cad/plate.stl' },
    { k: 'result', id: 'r1', for: 'c1', text: 'wrote hw/cad/plate.stl\nwrote hw/cad/none.stl' },
    say('Look at [the bracket](exports/bracket.stl), also `bracket v2.stl` and `exports/`. The board is in ../pcb/board.kicad_pcb and exports/bracket.stl is new.\n\n- exports/a.png\n- exports/b.png\n- exports/c.png\n- ../fw/main.c\n- [a drawing](exports/none.dxf)\n\n```\nls exports/a.png\n```'),
    { k: 'user', id: 'q2', text: 'And the part?' },
    { k: 'tool', id: 'c2', cwd: proj, near: ['y'], name: 'Bash', summary: 'make', detail: 'cd y && make' },
    say('It is part.stl.', { cwd: proj }));
  for (let k = 0; k < 12; k++) talk.push({ k: 'user', id: `v${k}`, text: `More ${k}` }, say(`Reply ${k}. ${'Some words about it. '.repeat(12)}`));
  let asked = 0;
  await page.route(/\/api\/chat\//, (r) => {
    const from = +new URL(r.request().url()).searchParams.get('offset');
    asked++;
    return r.fulfill({ json: { available: true, agent: 'claude', sid: 'e2e', offset: 100, cwd: proj, events: from === 100 ? [] : talk, more: false } });
  });
  await h.openWindow('e2e-cards');
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.cc-text').length > 40), 9000, 150);
  // Shown as a conversation whatever is in front of the shell.
  await page.evaluate(() => { const real = setCcMode; window.__cc = real; setCcMode = () => real(true); real(true); chatEl('chat-scroll').scrollTop = 1e9; });
  await sleep(900);
  await check(page, `${P} nothing is asked for far-off messages`, await page.evaluate(() => ![...linkStates.known.keys()].some((k) => k.startsWith(`${currentSession}/${currentIndex}\n`) && /exports|part\.stl/.test(k))), await page.evaluate(() => [...linkStates.known.keys()].join(' ; ').slice(0, 300)));
  const msg = page.locator('.cc-text', { hasText: 'Look at' });
  await msg.evaluate((e) => { e.scrollIntoView({ block: 'center' }); });
  const ready = await waitFor(() => page.evaluate(() => document.querySelectorAll('.cc-files .cc-file').length >= 6), 9000, 150);
  const seen = await page.evaluate(() => {
    const t = [...document.querySelectorAll('.cc-text')].find((e) => /Look at/.test(e.textContent));
    const row = t.nextElementSibling;
    const shown = [...row.querySelectorAll('li')].filter((l) => l.offsetParent);
    return {
      links: [...t.querySelectorAll('.file-link')].map((a) => [a.dataset.path, a.textContent, a.dataset.ok]),
      cards: [...row.querySelectorAll('.cc-file-name')].map((e) => e.textContent), subs: [...row.querySelectorAll('.cc-file-sub')].map((e) => e.textContent),
      shown: shown.length, more: (row.querySelector('.cc-files-btn') || {}).textContent, label: row.getAttribute('aria-label'),
    };
  });
  const none = await waitFor(() => page.evaluate(() => [...document.querySelectorAll('.cc-text .file-link')].some((a) => a.dataset.path === 'exports/none.dxf' && a.dataset.ok === '0' && a.textContent === 'a drawing')), 6000, 150);
  const has = (p, text, ok = '1') => seen.links.some((l) => l[0] === p && l[1] === text && l[2] === ok);
  await check(page, `${P} a Markdown link shows its label`, ready && has('exports/bracket.stl', 'the bracket'), JSON.stringify(seen.links));
  await check(page, `${P} names from the agent's folder, with a space, folders`, has('bracket v2.stl', 'bracket v2.stl') && has('exports/', 'exports/') && has('../pcb/board.kicad_pcb', '../pcb/board.kicad_pcb'), JSON.stringify(seen.links));
  await check(page, `${P} a label without its file says which`, none, JSON.stringify(seen.links));
  await check(page, `${P} a path in a code block`, seen.links.filter((l) => l[0] === 'exports/a.png' && l[2] === '1').length === 2, JSON.stringify(seen.links));
  await check(page, `${P} each file once, no source code, four and the rest`, seen.cards.join() === 'bracket.stl,bracket v2.stl,board.kicad_pcb,a.png,b.png,c.png' && seen.shown === 5 && seen.more === '2 more', JSON.stringify(seen));
  const odd = await page.evaluate(() => { const r = chatLinks.cardRow([{ ref: 'x', v: { path: '/a/b\\\u202egpj.stl', kind: 'view', viewer: 'mesh' } }], null); return [r.querySelector('.cc-file-name').textContent, r.querySelector('button').title]; });
  await check(page, `${P} a name that is turned around says so on its card`, odd.join(' ') === 'b\\<U+202E>gpj.stl /a/b\\<U+202E>gpj.stl', JSON.stringify(odd));
  await check(page, `${P} kind and age`, seen.subs[0] === '3D model · just now' || /^3D model · \d+m ago$/.test(seen.subs[0]), JSON.stringify(seen.subs));
  await check(page, `${P} a picture has a thumbnail`, await waitFor(() => page.evaluate(() => { const i = document.querySelector('.cc-files img'); return i && i.complete && i.naturalWidth === 2 && getComputedStyle(i).opacity === '1'; }), 6000, 150));
  for (const colorScheme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme });
    await sleep(400);
    await page.screenshot({ path: path.join(OUT, `cards-${colorScheme}.png`) });
  }
  // The tool call, unfolded.
  const tool = page.locator('.cc-tool', { hasText: 'openscad' });
  await tool.locator('.cc-tool-name').tap();
  const res = await waitFor(() => tool.evaluate((e) => { const a = [...e.querySelectorAll('.cc-tool-result .file-link')]; return a.length === 2 && a.every((x) => x.dataset.ok) && a.map((x) => x.dataset.ok).join(''); }), 6000, 150);
  await check(page, `${P} what a tool printed is linked`, res === '10', res);
  await tool.locator('.cc-tool-name').tap();
  // "part.stl" is in two folders; the agent had been in y.
  const where = () => page.evaluate(() => Math.round(chatEl('chat-scroll').scrollTop));
  const part = page.locator('.cc-text .file-link[data-path="part.stl"]');
  await part.evaluate((e) => { e.scrollIntoView({ block: 'center' }); });
  await waitFor(() => part.evaluate((e) => e.dataset.ok === '1'), 6000, 150);
  await part.tap();
  const o = await waitFor(async () => { const m = await modelOpen(page); return m && m.dir && m; }, 9000, 150);
  await check(page, `${P} the folder of the turn's commands decides`, o && o.dir === path.join(proj, 'y'), JSON.stringify(o));
  await page.goBack(); await sleep(600);

  // Card -> viewer -> Back: the same place, by keyboard too.
  await msg.evaluate((e) => { e.scrollIntoView({ block: 'start' }); });
  await sleep(700);
  const y0 = await where();
  await page.locator('.cc-file', { hasText: 'bracket.stl' }).first().tap();
  const card = await waitFor(() => modelOpen(page), 9000, 150);
  await check(page, `${P} a card opens its file`, card && card.name === 'bracket.stl', JSON.stringify(card));
  await sleep(800);
  await page.goBack(); await sleep(700);
  await check(page, `${P} Back is where the chat was`, !(await modelOpen(page)) && Math.abs((await where()) - y0) <= 1, `${y0} -> ${await where()}`);
  await page.locator('.cc-files-btn').first().focus();
  await page.keyboard.press('Enter');
  await check(page, `${P} the rest unfolds, and has the focus`, await page.evaluate(() => /b\.png/.test(document.activeElement.textContent) && [...document.querySelector('.cc-files').querySelectorAll('li')].filter((l) => l.offsetParent).length === 6));
  await page.locator('.cc-file', { hasText: 'bracket v2.stl' }).first().focus();
  await page.keyboard.press('Enter');
  const key = await waitFor(() => modelOpen(page), 9000, 150);
  await check(page, `${P} the keyboard opens a card`, key && key.name === 'bracket v2.stl', JSON.stringify(key));
  await page.goBack(); await sleep(500);

  // Scrolling up: rows appear above without moving what is read.
  const was = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 640 });
  await sleep(900);
  await msg.evaluate((e) => { e.scrollIntoView({ block: 'start' }); });
  await sleep(500);
  await page.screenshot({ path: path.join(OUT, 'cards-320.png') });
  const wide = await page.evaluate(() => { const b = chatEl('chat-scroll'), r = b.getBoundingClientRect(); return b.scrollWidth <= b.clientWidth + 1 && [...document.querySelectorAll('.cc-file')].filter((e) => e.offsetParent).every((e) => { const q = e.getBoundingClientRect(); return q.left >= r.left - 1 && q.right <= r.right + 1; }); });
  await check(page, `${P} fits 320 px`, wide);
  await page.setViewportSize(was);
  await sleep(500);
  const jump = await page.evaluate(async () => {
    const box = chatEl('chat-scroll');
    const text = [...document.querySelectorAll('.cc-text')].find((e) => /Look at/.test(e.textContent));
    const next = text.nextElementSibling.nextElementSibling || text.parentNode.nextElementSibling;
    // As if the row under it had not been there yet, and it is above the screen.
    text.nextElementSibling.remove(); text._cards = '';
    box.scrollTop += next.getBoundingClientRect().top - box.getBoundingClientRect().top - 5;
    chat.stick = false;
    const a = next.getBoundingClientRect().top;
    chatLinks.look();
    await new Promise((r) => setTimeout(r, 300));
    return [a, next.getBoundingClientRect().top, text.nextElementSibling.className];
  });
  await check(page, `${P} a row that comes in above does not move the text`, Math.abs(jump[0] - jump[1]) <= 1.5 && /cc-files/.test(jump[2]), JSON.stringify(jump));
  await page.evaluate(() => { setCcMode = window.__cc; });
  await page.unroute(/\/api\/chat\//);
};

// ---- reading fonts (#144) ----------------------------------------------------
scenarios.fonts = async (page, h) => {
  const P = 'fonts:';
  await h.openWindow('e2e-links');
  await page.evaluate(() => { goBack(); });
  await sleep(400);
  await page.evaluate(() => openAppearanceDrawer());
  await page.waitForSelector('#font-sans-row .font-btn');
  const names = await page.$$eval('#font-sans-row .font-btn-name, #font-mono-row .font-btn-name', (e) => e.map((x) => x.textContent));
  await check(page, `${P} pickers list every bundled font`, ['Atkinson Hyperlegible', 'Lexend', 'Inter', 'JetBrains Mono', 'IBM Plex Mono'].every((n) => names.includes(n)), JSON.stringify(names));
  await page.click('[data-font-sans="atkinson"]');
  await page.click('[data-font-mono="jetbrains"]');
  const loaded = await waitFor(() => page.evaluate(async () => {
    await document.fonts.ready;
    // load, not check: a face nothing on the page uses yet is not fetched.
    const got = await Promise.all(["16px 'Atkinson Hyperlegible'", "16px 'JetBrains Mono'"].map((f) => document.fonts.load(f)));
    return got.every((f) => f.length) && 'ok';
  }), 6000, 200);
  await check(page, `${P} the picked faces load from the app`, loaded);
  // A size means the same in each: lower-case letters about as tall.
  const tall = await page.evaluate(async () => {
    const x = document.createElement('canvas').getContext('2d');
    const out = {};
    for (const f of ["'Atkinson Hyperlegible'", 'Lexend', 'Inter']) {
      await document.fonts.load(`400 200px ${f}`);
      x.font = `400 200px ${f}`;
      out[f] = x.measureText('x').actualBoundingBoxAscent;
    }
    return out;
  });
  await check(page, `${P} the message fonts are the same size at the same setting`, Math.min(...Object.values(tall)) / Math.max(...Object.values(tall)) > 0.94, JSON.stringify(tall));
  const fam = await page.evaluate(() => [getComputedStyle(document.body).getPropertyValue('--font-sans'), getComputedStyle(document.body).getPropertyValue('--font-mono')]);
  await check(page, `${P} applied to the page`, /Atkinson/.test(fam[0]) && /JetBrains/.test(fam[1]), JSON.stringify(fam));
  if (process.env.E2E_DEBUG) { await page.evaluate(() => document.getElementById('font-sans-row').scrollIntoView({ block: 'start' })); await sleep(400); await page.screenshot({ path: path.join(OUT, 'fonts-sheet.png') }); }
  await check(page, `${P} pressed state follows`, await page.evaluate(() => document.querySelector('[data-font-sans="atkinson"]').getAttribute('aria-pressed') === 'true'));
  await page.evaluate(() => closeAppearanceDrawer());
  // Survives a reload; reaches the chat and the terminal.
  await page.reload();
  await page.waitForSelector('.window-name', { state: 'attached' });
  await h.openWindow('e2e-links');
  const after = await page.evaluate(() => ({
    chat: getComputedStyle(document.getElementById('chat-scroll')).fontFamily,
    term: nativeTerm.term && nativeTerm.term.options.fontFamily,
  }));
  if (process.env.E2E_DEBUG) { await h.type('cat e2e/fixtures/links.txt'); await page.keyboard.press('Enter'); await sleep(1200); await page.screenshot({ path: path.join(OUT, 'fonts-chat.png') }); }
  await check(page, `${P} kept after reload, in the chat and the terminal`, /JetBrains/.test(after.chat) && /JetBrains/.test(after.term || ''), JSON.stringify(after));
  // Back to the defaults for the rest of the run.
  await page.evaluate(() => { localStorage.removeItem('hb.fontSans'); localStorage.removeItem('hb.fontMono'); hbApplyFonts(); });
};

// Settings changed, then back into a conversation: it is still one. The agent
// draws in place on the alternate screen; a desktop has had the window wide.
// (What the transcript says comes from here, like in links_cards.)
scenarios.fonts_reopen = async (page, h, w) => {
  const P = 'fonts reopen:';
  const x = await freshWindow(page, h, w);
  let wait = 0;
  const events = [{ kind: 'user', text: 'Question' }, { kind: 'text', text: 'Answer' }];
  await page.route(new RegExp(`/api/chat/${S}/${x.i}\\?`), async (r) => {
    const from = +new URL(r.request().url()).searchParams.get('offset');
    if (wait) await sleep(wait);
    await r.fulfill({ json: { available: true, agent: 'claude', sid: 'e2e', offset: 100, events: from === 100 ? [] : events, more: false } }).catch(() => {});
  });
  const view = () => page.evaluate(() => {
    const c = chatEl('chat-view').classList;
    return c.contains('cc-screen') ? 'screen' : c.contains('cc-mode') ? 'messages' : 'shell';
  });
  const list = async () => { await page.evaluate(() => { if (currentSession !== null) goBack(); }); await sleep(300); };
  // Every view it goes through, from the tap until it has settled.
  const reopen = async (ms = 2500) => {
    await list();
    await page.evaluate(() => {
      window.__views = [];
      const v = chatEl('chat-view');
      window.__viewTimer = setInterval(() => {
        if (currentSession === null || v.hidden || !nativeTerm.term) return;
        const n = v.classList.contains('cc-screen') ? 'screen' : v.classList.contains('cc-mode') ? 'messages' : 'shell';
        if (window.__views[window.__views.length - 1] !== n) window.__views.push(n);
      }, 16);
    });
    await h.openWindow(x.name);
    await sleep(ms);
    return page.evaluate(() => { clearInterval(window.__viewTimer); return { views: window.__views, box: agentBoxVisible() }; });
  };
  const still = (r) => r.box && r.views.join() === 'messages';
  let desk = null;
  try {
    await h.type(NODE('fake-agent.js')); await sendIt(page);
    const up = await waitFor(async () => (await h.target()) === 'agent' && (await view()) === 'messages', 8000, 100);
    await check(page, `${P} the agent shows as a conversation`, up, await view());
    const size = await page.evaluate(() => ({ cols: nativeTerm.term.cols, rows: nativeTerm.term.rows }));
    await list();
    await page.evaluate(() => openAppearanceDrawer());
    await page.waitForSelector('[data-font-sans="atkinson"]');
    await page.click('[data-font-sans="atkinson"]');
    await page.evaluate(() => closeAppearanceDrawer());
    let r = await reopen();
    await check(page, `${P} another message font, then back into it`, still(r), JSON.stringify(r));
    if (ENGINE === 'native') {
      desk = await require('../lib/upteld/client').connect({ ns: NS, autostart: false });
      const bad = [];
      for (const more of [0, 1, 2]) {
        await list();
        await desk.attach(`${S}:${x.i}`, { cols: 112, rows: size.rows + more });
        desk.write('');
        await waitFor(async () => (await desk.ls()).some((v) => v.target === `${S}:${x.i}` && v.cols === 112), 4000, 60);
        await sleep(400); // it draws itself that wide
        await reopen(1500); // the phone's size: it draws itself again
        await desk.detach();
        r = await reopen(); // the same size: what the daemon kept is all there is
        if (!r.box || r.views[r.views.length - 1] !== 'messages') bad.push([more, r, (await h.screen()).split('\n').slice(-8)]);
      }
      await check(page, `${P} ... after a desktop had it wide`, !bad.length, JSON.stringify(bad));
    }
    wait = 1200;
    r = await reopen(3000);
    await check(page, `${P} not shown as a shell while the server is slow to answer`, still(r), JSON.stringify(r));
    wait = 0;
    // The code font comes late: the terminal is measured again.
    await page.route(/jetbrains.*woff2/, async (q) => { await sleep(4500); await q.continue().catch(() => {}); });
    await page.evaluate(() => { localStorage.setItem('hb.fontMono', 'jetbrains'); localStorage.setItem('hb.termSize', '16'); }); // (16px: other columns than the fallback's)
    await page.reload();
    await page.waitForSelector('.window-name', { state: 'attached' });
    await h.openWindow(x.name);
    const fits = () => page.evaluate(() => { const t = nativeTerm.term, d = termDims(); return { is: `${t.cols}x${t.rows}`, fits: `${d.cols}x${d.rows}`, font: [...document.fonts].some((f) => /JetBrains/.test(f.family) && f.weight === '400' && f.status === 'loaded') }; });
    const ok = await waitFor(async () => { const f = await fits(); return f.font && f.is === f.fits; }, 12000, 100);
    await check(page, `${P} a code font that comes late: the terminal fits`, ok && await sleep(500).then(async () => { const f = await fits(); return f.is === f.fits; }), JSON.stringify(await fits()));
    await check(page, `${P} ... and it is a conversation`, await waitFor(async () => (await view()) === 'messages', 5000, 100), await view());
  } finally {
    if (desk) desk.close();
    await page.unroute(/jetbrains.*woff2/).catch(() => {});
    await page.evaluate(() => { localStorage.removeItem('hb.fontSans'); localStorage.removeItem('hb.fontMono'); setTextSize('term', null); hbApplyFonts(); applyTermFont(); if (currentSession !== null) goBack(); });
    await page.unroute(new RegExp(`/api/chat/${S}/${x.i}\\?`)).catch(() => {});
  }
};

// A second terminal on the same window (the tmux mirror pane, a desktop
// `uptel attach`): wider than the phone, watching only. The agent keeps
// asking its terminals questions and every terminal answers; those answers
// must not hand the window's size to the wide one, or the phone draws a
// 166-column screen in its own width (each box rule wrapped into four lines).
// (upteld's own client is the other screen here: native only.)
scenarios.sharedsize = async (page, h, w) => {
  if (ENGINE === 'tmux') return desktopTmux(page, h);
  if (ENGINE !== 'native') return;
  const P = 'sharedsize:';
  const target = `${S}:${w.size}`;
  await h.openWindow('e2e-size');
  // The machine's own shell, with its user's start-up files: it takes the time
  // it takes, and what is typed before its prompt can be lost.
  const t0 = Date.now();
  const ready = await waitFor(async () => (await h.target()) === 'shell' && (await h.screen()).trim() !== '', 60000, 100);
  await check(page, `${P} the shell shows its prompt`, ready, `not within ${Date.now() - t0} ms`);
  if (!ready) return;
  if (Date.now() - t0 > 3000) console.log(`  sharedsize: the shell took ${Date.now() - t0} ms more to show its prompt`);
  const pageSize = () => page.evaluate(() => ({ cols: nativeTerm.term.cols, rows: nativeTerm.term.rows }));
  const mine = await pageSize();
  const { connect } = require('../lib/upteld/client');
  const other = await connect({ ns: NS, autostart: false });
  const winSize = async () => { const x = (await other.ls()).find((v) => v.target === target); return x && { cols: x.cols, rows: x.rows }; };
  const same = (a, b) => !!a && !!b && a.cols === b.cols && a.rows === b.rows;
  let answered = 0;
  try {
    other.on('data', (d) => {
      const s = d.toString('latin1');
      // Later than the phone's own answers (terminals answer in any order,
      // and the last one used to win the size).
      if (s.includes('\x1b[6n')) setTimeout(() => { answered++; other.write('\x1b[43;1R'); }, 700);
      if (s.includes('\x1b[c')) setTimeout(() => other.write('\x1b[?62;22c'), 700);
    });
    await other.attach(target, { cols: 166, rows: 43, passive: true });
    await sleep(500);
    await check(page, `${P} a watching terminal leaves the size alone`, same(await winSize(), mine), JSON.stringify([await winSize(), mine]));
    await clearComposer(page);
    await h.type(withEnv('FAKE_QUERY', 1, 'node e2e/fake-agent.js'));
    await page.keyboard.press('Enter');
    const up = await waitFor(() => page.evaluate(() => composerKind() === 'agent'), 12000, 200);
    await check(page, `${P} the agent starts`, up, await tail(h, 4));
    await clearComposer(page);
    await h.type('hello there'); await sleep(300); await page.tap('.chat-send');
    await waitFor(() => answered >= 3, 8000, 100);
    await sleep(2000);
    await check(page, `${P} the watching terminal answered the agent's queries`, answered >= 3, String(answered));
    // The phone's own height can change meanwhile (a notice over the header).
    const [now, own] = [await winSize(), await pageSize()];
    await check(page, `${P} its answers do not take the size from the phone`, now.cols === mine.cols && same(now, own), JSON.stringify([now, own, mine]));
    await check(page, `${P} the phone's terminal still matches the window`, same(await pageSize(), await winSize()), JSON.stringify([await pageSize(), await winSize()]));
    // The agent redraws while it works: a look in the middle of that sees half
    // a box. One that is wrapped or drawn twice stays so.
    let rules = 0;
    await waitFor(async () => (rules = (await h.screen()).split('\n').filter((l) => /^─{8,}\s*$/.test(l)).length) === 2, 3000, 150);
    await check(page, `${P} the input box is drawn once, not wrapped`, rules === 2, `${rules} rule lines | ` + await tail(h, 8));
    // Real typing there still takes the size, and the phone takes it back.
    other.write('x');
    const wide = await waitFor(async () => same(await winSize(), { cols: 166, rows: 43 }), 4000, 100);
    await check(page, `${P} typing in the other terminal takes the size`, wide, JSON.stringify(await winSize()));
    other.write('\x7f');
    // While the other terminal has the size, the phone still shows the agent
    // (it used to read a 166-column screen as 41 columns, lose the input box
    // and fall back to the shell interface).
    await sleep(3000);
    const seen = () => page.evaluate(() => ({ kind: composerKind(), tui: (window.hbTui() || {}).kind, cc: ccMode(), cols: nativeTerm.term.cols, away: document.body.classList.contains('size-away') }));
    const sv = await seen();
    await check(page, `${P} the phone still shows the agent while the other terminal has the size`, sv.kind === 'agent' && sv.tui === 'agent' && sv.cc, JSON.stringify(sv) + ' | ' + await tail(h, 5));
    await check(page, `${P} the phone draws the window at its real size meanwhile, and says so`, sv.cols === 166 && sv.away, JSON.stringify(sv));
    try { await page.screenshot({ path: path.join(OUT, 'sharedsize-away.png') }); } catch (_) {}
    // Something of the page's own moves, nobody touches the phone.
    const pad = (px) => page.evaluate((v) => { document.querySelector('.session-header').style.paddingTop = v; }, px);
    await pad('90px'); await sleep(1200);
    await check(page, `${P} a banner on the phone does not take the size back`, same(await winSize(), { cols: 166, rows: 43 }), JSON.stringify(await winSize()));
    await page.tap('#size-away');
    const fits = await waitFor(async () => { const [x, p] = [await winSize(), await pageSize()]; return same(x, p) && p.rows < mine.rows && p.cols === mine.cols; }, 4000, 100);
    await check(page, `${P} ... and a tap takes it at the size it has now`, fits, JSON.stringify([await winSize(), await pageSize(), mine]));
    await pad('');
    const back = await waitFor(async () => same(await winSize(), await pageSize()), 4000, 100);
    await check(page, `${P} tapping the notice takes the size back`, back, JSON.stringify([await winSize(), await pageSize()]));
    const after = await waitFor(async () => { const v = await seen(); return !v.away && v.cols === mine.cols && v.kind === 'agent' && v; }, 4000, 100);
    await check(page, `${P} and the notice goes away, agent still showing`, after, JSON.stringify(await seen()));
  } finally {
    await sleep(900); // let its last answers go before it leaves
    other.close();
  }
  await clearComposer(page);
  await h.type('/exit'); await sleep(300); await page.tap('.chat-send');
  await waitFor(() => page.evaluate(() => composerKind() === 'shell'), 8000, 200);
};

// The same with tmux: a terminal at the desk, 80x24, that shows the window too.
// It has fewer rows than the phone, whose rest tmux used to fill with dots.
async function desktopTmux(page, h) {
  const P = 'sharedsize (tmux):';
  const { index } = (await api('/api/windows')).find((x) => x.name === 'e2e-size');
  const env = { ...process.env, TMUX_TMPDIR: path.join(OUT, `tmux-${process.pid}`) };
  delete env.TMUX;
  const size = () => execFileSync('tmux', ['display-message', '-p', '-t', `=${S}:${index}`, '#{window_width}x#{window_height}'], { env, encoding: 'utf8' }).trim();
  const look = () => page.evaluate(() => {
    const b = nativeTerm.term.buffer.active;
    let dots = 0;
    for (let y = 0; y < b.length; y++) if (/(?:\u00b7|\.){12}|~{12}/.test(b.getLine(y).translateToString(true))) dots++;
    return { size: `${nativeTerm.term.cols}x${nativeTerm.term.rows}`, away: document.body.classList.contains('size-away'), dots };
  });
  const both = async () => JSON.stringify([size(), await look()]);
  const phoneHasIt = (ms = 5000) => waitFor(async () => { const l = await look(); return !l.away && l.dots === 0 && l.size === size() && !/^80x/.test(l.size); }, ms, 100);
  const deskHasIt = (ms = 5000) => waitFor(async () => { const l = await look(); return size() === '80x23' && l.away && l.size === '80x23'; }, ms, 100);
  const desk = require('node-pty').spawn('tmux', ['new-session', '-t', S, '-s', 'e2e-desk', ';', 'select-window', '-t', `e2e-desk:${index}`], { name: 'xterm-256color', cols: 80, rows: 24, cwd: ROOT, env });
  desk.onData(() => {});
  try {
    await waitFor(() => size() === '80x23', 5000);
    await h.openWindow('e2e-size');
    await check(page, `${P} opened on the phone, the window fills it`, await phoneHasIt(), await both());
    await sleep(2500);
    await check(page, `${P} ... and stays so`, await phoneHasIt(300), await both());
    try { await page.screenshot({ path: path.join(OUT, 'desk-tmux.png') }); } catch (_) {}
    desk.write('#');
    await check(page, `${P} typing at the desk takes the size, and the phone says so`, await deskHasIt(), await both());
    await page.tap('#size-away');
    await check(page, `${P} a tap fits it to the phone again`, await phoneHasIt(), await both());
    desk.write('\x7f');
    await deskHasIt();
    await clearComposer(page);
    await h.type('echo from-the-phone'); await sleep(200); await page.tap('.chat-send');
    await check(page, `${P} so does sending from the phone`, await phoneHasIt(), await both());
    await check(page, `${P} ... and the command has run`, await waitFor(async () => /^from-the-phone$/m.test(await capture(index)), 5000), await capture(index));
    await page.evaluate(() => { if (currentSession !== null) goBack(); });
    await check(page, `${P} with the phone back at its list, the desk has its size`, await waitFor(() => size() === '80x23', 5000), size());
  } finally {
    try { desk.kill(); } catch (_) {}
  }
}

// ---- scrolling, and what it does to the agent's window ----------------------------
// Scrolling the messages, or having scrolled the terminal, never turns the
// conversation into the agent's raw screen with "has something open".
const finger = async (page) => {
  const cdp = await page.context().newCDPSession(page);
  return async (dy) => {
    const y0 = dy > 0 ? 180 : 180 - dy;
    const at = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: 200, y }] });
    await at('touchStart', y0);
    for (let k = 1; k <= 12; k++) { await at('touchMove', y0 + dy * k / 12); await sleep(20); }
    await at('touchEnd');
  };
};
scenarios.scrolling = async (page, h, w) => {
  if ((args.browser || 'chromium') !== 'chromium' || WIN) return; // (touches come from its debugger)
  const swipe = await finger(page);
  const P = 'scrolling:';
  const events = [];
  for (let i = 0; i < 60; i++) events.push({ k: i % 2 ? 'text' : 'user', text: `Line ${i} of the conversation` });
  const talk = /\/api\/chat\/[^/]+\/\d+\?/;
  await page.route(talk, async (r) => {
    const from = +new URL(r.request().url()).searchParams.get('offset');
    await r.fulfill({ json: { available: true, agent: 'claude', sid: 'e2e', offset: 100, events: from === 100 ? [] : events, more: false } }).catch(() => {});
  });
  // Every view it goes through while something is done to it.
  const watch = async (fn, ms = 2500) => {
    await page.evaluate(() => {
      window.__views = [];
      window.__viewTimer = setInterval(() => {
        const v = chatEl('chat-view'), c = v.classList;
        if (v.hidden) return;
        const n = (c.contains('cc-screen') ? 'screen' : c.contains('cc-mode') ? 'messages' : 'shell') + (chatEl('agent-elsewhere').hidden ? '' : '+keys');
        if (window.__views[window.__views.length - 1] !== n) window.__views.push(n);
      }, 16);
    });
    await fn();
    await sleep(ms);
    return page.evaluate(() => { clearInterval(window.__viewTimer); return { views: window.__views.join(), box: agentBoxVisible(), size: `${nativeTerm.term.cols}x${nativeTerm.term.rows}`, copy: !!nativeTerm.pane.copyMode, asks: chatEl('chat-input').placeholder }; });
  };
  const start = async (cmd) => {
    const x = await freshWindow(page, h, w);
    await h.type(`seq 1 200; ${cmd}`); await sendIt(page);
    const up = await waitFor(async () => (await h.target()) === 'agent' && await page.evaluate(() => ccMode() && agentBoxVisible()), 10000, 100);
    await check(page, `${P} ${x.name}: a conversation`, up, await tail(h, 5));
    await sleep(1500);
    return x;
  };
  const same = async (what, fn, more = () => true) => {
    const r = await watch(fn);
    await check(page, `${P} ${what}`, r.views === 'messages' && more(r), JSON.stringify(r));
  };
  try {
    // An agent that scrolls by itself (it has the mouse).
    await start(NODE('fake-agent.js'));
    for (let i = 0; i < 9; i++) { await setText(page, `/help ${i}`); await sleep(300); await sendIt(page); await sleep(400); }
    const below = async () => /lines below/.test(await h.screen());
    await page.evaluate(() => toggleChatView());
    await sleep(500);
    await swipe(300);
    await check(page, `${P} a swipe in the terminal view scrolls the agent`, await waitFor(below, 3000), await tail(h, 5));
    await same('back in the messages it is at its end again', () => page.evaluate(() => toggleChatView()));
    await check(page, `${P} ... on its screen, too`, !(await below()), await tail(h, 5));
    // "Jump to live", from the terminal view, with something half written.
    const jump = async () => { await page.tap('#scroll-menu-btn'); await page.tap('.scroll-menu-item:has-text("Jump to live")'); };
    await setText(page, 'half'); await sleep(300);
    await page.evaluate(() => toggleChatView());
    await sleep(500);
    await swipe(300); await swipe(300);
    const up = await waitFor(below, 3000);
    await jump();
    await check(page, `${P} Jump to live, for an agent that scrolls by itself`, up && await waitFor(async () => !(await below()), 3000), await tail(h, 5));
    await check(page, `${P} ... what was half written is still there`, /❯ half/.test(await h.screen()), await tail(h, 5));
    await page.evaluate(() => toggleChatView());
    await sleep(500);
    await clearComposer(page);
    // Sent just while the agent draws its box again.
    const noBox = (ms) => page.evaluate((ms) => { const f = agentRead; agentRead = () => null; setTimeout(() => { agentRead = f; scheduleChatRender(); }, ms); }, ms); // eslint-disable-line no-global-assign
    await same('sent while its box is being drawn', async () => { await setText(page, '/help drawn'); await sleep(300); await noBox(400); await sendIt(page); });
    await check(page, `${P} ... it arrives`, (await h.val()) === '' && /help drawn/.test(await h.screen()), JSON.stringify([await h.val(), await tail(h, 8)]));
    // Gone for longer: kept, and the messages are back when the box is.
    await setText(page, '/help kept'); await sleep(300); await noBox(2500); await sendIt(page);
    await sleep(1500);
    await check(page, `${P} not at its box: the message is kept, its screen shows`, (await h.val()) === '/help kept' && await page.evaluate(() => chatEl('chat-view').classList.contains('cc-screen')), await h.val());
    await check(page, `${P} ... and the messages come back with it`, await waitFor(() => page.evaluate(() => ccMode() && !chatEl('chat-view').classList.contains('cc-screen')), 4000));
    await clearComposer(page);
    // What really is open still shows, with its keys, and a swipe leaves it.
    const shows = () => page.evaluate(() => chatEl('chat-view').classList.contains('cc-screen') && !chatEl('agent-elsewhere').hidden);
    await setText(page, '/rewind'); await sleep(400); await sendIt(page);
    await check(page, `${P} an open dialog: its screen and keys`, await waitFor(shows, 5000), await tail(h, 5));
    await swipe(-300); await sleep(1000);
    await check(page, `${P} ... after a swipe, too`, await shows(), await tail(h, 5));
    await h.key('esc');
    await check(page, `${P} ... closed: the messages`, await waitFor(async () => !(await shows()) && page.evaluate(() => ccMode() && !chatEl('chat-view').classList.contains('cc-screen')), 5000), await tail(h, 5));

    // One without a key for it, scrolled far back at the desk: the wheel, until it stands still.
    await start(withEnv('FAKE_NO_END', 1, withEnv('FAKE_LINES', 1500, NODE('fake-agent.js'))));
    await page.evaluate(() => toggleChatView());
    await sleep(500);
    await page.evaluate(() => { for (let i = 0; i < 400; i++) nativeScrollStep(-1); appBack = 0; });
    const far = await waitFor(async () => /↓ 1\d{3} lines below/.test(await h.screen()), 4000);
    await jump();
    await check(page, `${P} ... and for one without a key for it, 1,400 lines back`, far && await waitFor(async () => !(await below()), 10000), await tail(h, 5));
    await page.evaluate(() => toggleChatView());

    // An editor or a list that takes the mouse only gets back what was scrolled here.
    const prog = path.join(OUT, 'mouse.js');
    fs.writeFileSync(prog, `let up = 0, down = 0; const o = process.stdout;
o.write('\\x1b[?1049h\\x1b[?1000h\\x1b[?1006h');
const show = () => o.write('\\x1b[Hup ' + up + ' down ' + down + ' ');
process.stdin.setRawMode(true); show();
process.stdin.on('data', (d) => { for (const m of String(d).matchAll(/\\x1b\\[<(6[45]);/g)) { if (m[1] === '64') up++; else down++; } show(); });
`);
    await freshWindow(page, h, w, `node ${prog}`);
    await page.evaluate(() => { if (chatActive()) toggleChatView(); });
    await waitFor(async () => /up 0 down 0/.test(await h.screen()), 5000);
    await page.evaluate(() => { for (let i = 0; i < 5; i++) nativeScrollStep(-1); });
    await waitFor(async () => /up 5 down 0/.test(await h.screen()), 3000);
    await jump();
    await sleep(1500);
    await check(page, `${P} ... another program gets back only what was scrolled here`, /up 5 down 5 /.test(await h.screen()), (await h.screen()).slice(0, 60));
    await page.evaluate(() => toggleChatView());

    if (ENGINE !== 'tmux') return;
    const env = { ...process.env, TMUX_TMPDIR: path.join(OUT, `tmux-${process.pid}`) };
    delete env.TMUX;
    const tm = (...a) => execFileSync('tmux', a, { env, encoding: 'utf8' }).trim();
    // One that leaves scrolling to the terminal.
    const x = await start(withEnv('FAKE_REDRAW_MS', 1500, NODE('fake-inline-agent.js')));
    const T = `=${S}:${x.i}`;
    const is = (f) => tm('display-message', '-p', '-t', T, f);
    await page.evaluate(() => toggleChatView());
    await sleep(500);
    for (let i = 0; i < 4; i++) { await swipe(300); await sleep(300); }
    await check(page, `${P} a swipe in the terminal view scrolls tmux`, await waitFor(() => is('#{pane_in_mode}') === '1', 4000), is('#{pane_in_mode}'));
    await sleep(1000);
    await same('back in the messages tmux has left its history', () => page.evaluate(() => toggleChatView()), (r) => r.box && !r.copy);

    // Someone at the desk has the window, wider, and reads back in it.
    const desk = require('node-pty').spawn('tmux', ['new-session', '-t', S, '-s', 'e2e-scroll', ';', 'select-window', '-t', `e2e-scroll:${x.i}`], { name: 'xterm-256color', cols: 120, rows: 40, cwd: ROOT, env });
    desk.onData(() => {});
    try {
      await sleep(800);
      desk.write('q'); await sleep(300); desk.write('\x7f');
      await check(page, `${P} the desk has the size`, await waitFor(() => is('#{window_width}') === '120', 5000), is('#{window_width}'));
      await sleep(1500);
      const kept = (r) => r.box && r.size.startsWith('120x');
      await same('scrolling the messages up leaves the window alone', () => swipe(300), kept);
      await same('... and down', () => swipe(-300), kept);
      await same('... and past the end', async () => { await swipe(-300); await swipe(-300); }, kept);

      await same('the desk reads back: still the messages', async () => { tm('copy-mode', '-t', T); tm('send-keys', '-t', T, '-X', '-N', '60', 'scroll-up'); }, (r) => r.copy && r.asks === 'Message Claude');
      await same('... while they are scrolled', () => swipe(300), (r) => r.copy);
      await check(page, `${P} ... and the desk stays where it reads`, is('#{pane_in_mode}') === '1', is('#{pane_in_mode}'));
      // Writing takes the size, and the agent is slow to draw itself again.
      await same('writing a message takes the window: still the messages', async () => { await setText(page, 'from the phone'); await sleep(400); await sendIt(page); });
      await check(page, `${P} a message sent meanwhile arrives, once`, await waitFor(async () => (await x.cap()).split('MSG<from the phone>').length === 2, 8000, 100), (await x.cap()).slice(-300));

      // A long conversation: printed again in the new size before the box is.
      const y = await start(withEnv('FAKE_REPRINT_MS', 6000, NODE('fake-inline-agent.js')));
      const back = async () => { const r = await waitFor(() => page.evaluate(() => agentBoxVisible()), 12000, 100); await sleep(300); return r; };
      tm('select-window', '-t', `e2e-scroll:${y.i}`); await sleep(300);
      const wide = async () => { desk.write('q'); await sleep(300); desk.write('\x7f'); return waitFor(() => tm('display-message', '-p', '-t', `=${S}:${y.i}`, '#{window_width}') === '120', 5000); };
      await same('the desk takes it', wide);
      await back();
      // (The app was away, and opened again.)
      await same('so does the phone, and all through the long reprint', async () => {
        await page.evaluate(() => { sendNativeControl('release'); document.dispatchEvent(new Event('visibilitychange')); });
        await sleep(3000);
        await back();
      }, (r) => r.box && r.size.startsWith('41x'));
    } finally { try { desk.kill(); } catch (_) {} }
  } finally {
    await page.unroute(talk).catch(() => {});
    await page.evaluate(() => { if (currentSession !== null) goBack(); });
  }
};

// ---- the message box and the keyboard ---------------------------------------------
// iOS covers the page and shrinks the visual viewport only. It can say so late,
// half, or not at all (a stand-in: no browser here has such a keyboard).
scenarios.keyboard = async (page) => {
  const P = 'keyboard:';
  const ctx = await page.context().browser().newContext({ ...devices['iPhone 13'], serviceWorkers: 'block' });
  try {
    const p = await ctx.newPage();
    await p.addInitScript(() => {
      try { localStorage.setItem('hb.chatView', '1'); } catch (_) {}
      const vv = new EventTarget();
      for (const [k, get] of Object.entries({ offsetTop: () => 0, offsetLeft: () => 0, pageTop: () => 0, pageLeft: () => 0, scale: () => 1, width: () => innerWidth, height: () => innerHeight - (window.__kb || 0) })) Object.defineProperty(vv, k, { get });
      Object.defineProperty(window, 'visualViewport', { get: () => vv });
      window.keyboard = (px, tell = true) => { window.__kb = px; if (tell) vv.dispatchEvent(new Event('resize')); };
    });
    await p.goto(BASE);
    await p.waitForSelector('.window-title', { state: 'attached', timeout: 15000 });
    await helpers(p).openWindow('e2e-agent2');
    // px between the message box and the bottom of the page
    const lift = () => p.evaluate(() => Math.round(innerHeight - document.getElementById('chat-composer').getBoundingClientRect().bottom));
    const at = async (what, px) => check(p, `${P} ${what}`, await waitFor(async () => (await lift()) === px, 1500), `${await lift()} px, not ${px}`);
    const open = async (px = 380) => { await p.focus('#chat-input'); for (const n of [120, 260, px]) { await p.evaluate((v) => keyboard(v), n); await sleep(30); } };
    const leave = () => p.evaluate(() => document.activeElement.blur());
    await at('the message box is at the bottom', 0);
    await open(); await at('it sits on the keyboard', 380);
    await p.evaluate(() => keyboard(336)); await at('... and follows its height', 336);
    await p.evaluate(() => { const i = document.getElementById('chat-input'); i.blur(); i.focus(); }); await sleep(100);
    await at('... and stays while the focus moves', 336);
    await leave(); await p.evaluate(() => keyboard(0)); await at('closed: at the bottom', 0);
    await open(); await p.evaluate(() => keyboard(0, false)); await leave();
    await at('closed, and nothing said', 0);
    await open(); await leave(); await p.evaluate(() => keyboard(150));
    await at('closed, the last word half way', 0);
    await open(); await leave();
    await at('closed, the viewport still at its old height', 0);
    await open(); await at('opened again', 380);
    // At its place at once, not when something else happens to move it later.
    const jumps = await p.evaluate(async () => {
      const out = [], frames = async (n) => { while (n--) await new Promise((r) => requestAnimationFrame(r)); };
      for (const px of [0, 336, 380, 300, 380, 0, 380]) {
        keyboard(px); await frames(3);
        out.push(Math.round(innerHeight - document.getElementById('chat-composer').getBoundingClientRect().bottom) - px);
      }
      return out;
    });
    await check(p, `${P} in one step: right above it at once, no gap`, jumps.every((d) => d === 0), `off by ${jumps.join(', ')} px`);
    // Away in another app, which closes it: the field keeps the focus.
    await p.evaluate(() => { keyboard(0, false); document.dispatchEvent(new Event('visibilitychange')); });
    await at('gone while the app was away', 0);
    await open(); await p.evaluate(() => keyboard(0, false));
    await p.touchscreen.tap(200, 200);
    await at('gone without a word, the field still in focus: a touch puts it right', 0);
    await p.focus('#chat-input'); await p.evaluate(() => keyboard(55));
    await at('a hardware keyboard: on its bar', 55);
    await p.evaluate(() => keyboard(0)); await open(300);
    const size = p.viewportSize();
    await p.setViewportSize({ width: size.height, height: size.width });
    await p.evaluate(() => keyboard(200)); await at('turned with the keyboard up', 200);
    await p.setViewportSize(size); await p.evaluate(() => keyboard(380)); await at('... and back', 380);
    // The terminal view goes by the same measure.
    await leave(); await p.evaluate(() => { keyboard(0); toggleChatView(); nativeTerm.term.focus(); }); await sleep(300);
    const end = () => p.evaluate(() => Math.round(innerHeight - document.getElementById('terminal-wrapper').getBoundingClientRect().bottom));
    await p.evaluate(() => keyboard(380));
    await check(p, `${P} terminal view: above the keyboard`, await waitFor(async () => (await end()) >= 380, 1500), String(await end()));
    await p.evaluate(() => { keyboard(0, false); nativeTerm.term.blur(); });
    await check(p, `${P} terminal view: down again, and nothing said`, await waitFor(async () => (await end()) === 0, 1500), String(await end()));
  } finally { await ctx.close(); }
};

// ---- a phone with a notch -------------------------------------------------------
// In the browser and as a home-screen app: what is above covers no terminal.
scenarios.notch = async (page, h, w) => {
  if (AGENTS.length) return;
  const P = 'notch:';
  const ctx = await page.context().browser().newContext({ viewport: { width: 402, height: 812 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  try {
    // (An app added when it still drew under the status bar may keep doing so.)
    for (const [how, app, top] of [['browser', false, 62], ['home-screen app', true, 0], ['home-screen app, under the clock', true, 62]]) {
      const p = await ctx.newPage();
      const cdp = await ctx.newCDPSession(p).catch(() => null); // Chromium only
      if (!cdp) return;
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, topMax: top, bottom: 34, bottomMax: 34, left: 0, right: 0 } });
      // (Nothing emulates this media feature, iOS, or its page that ends too early.)
      const short = top ? 59 : 0;
      if (app) {
        await p.route('**/style.css*', async (r) => {
          const x = await r.fetch();
          await r.fulfill({ response: x, body: (await x.text()).replaceAll('(display-mode: standalone)', 'all').replaceAll('(-webkit-touch-callout: none)', '(display: block)').replaceAll('100lvh', `(100% + ${short}px)`) });
        });
      }
      await p.goto(BASE);
      await p.waitForFunction(() => document.querySelector('.window-title'), null, { timeout: 10000 });
      const list = await p.evaluate(() => [...document.querySelectorAll('.header button')].filter((b) => b.offsetHeight).map((b) => Math.round(b.getBoundingClientRect().top)));
      await check(p, `${P} ${how}: the list's buttons are clear of the top`, list.length > 0 && list.every((y) => y >= Math.max(4, top)), JSON.stringify(list));
      // An app that still draws under the status bar is told how to get out of it.
      const old = await p.evaluate(() => {
        openAppearanceDrawer();
        const e = document.getElementById('old-icon'), r = { shown: e.getClientRects().length > 0, text: e.textContent.includes(location.origin) };
        closeAppearanceDrawer();
        return r;
      });
      await check(p, `${P} ${how}: Settings ${app && top ? 'says' : 'does not say'} to add the app again`, old.shown === (app && top > 0) && old.text, JSON.stringify(old));
      // The computer's name: one line, whole if it can be, and never under the buttons.
      for (const width of [402, 375]) {
        await p.setViewportSize({ width, height: 812 });
        for (const [name, whole] of [['box', true], ['my-laptop-from-2024', true], ['a-computer-with-a-name-that-fits-nowhere.example.org', false]]) {
          const n = await p.evaluate(async (t) => {
            document.body.classList.add('drawer-open');
            const h1 = document.querySelector('#list-view .header h1'), was = h1.textContent;
            h1.textContent = t;
            fitHostName();
            await new Promise((r) => setTimeout(r, 100)); // (the observer has its say)
            const b = h1.getBoundingClientRect(), size = parseFloat(getComputedStyle(h1).fontSize);
            h1.style.position = 'absolute'; h1.style.width = 'max-content'; // (scrollWidth is rounded)
            const all = h1.getBoundingClientRect().width;
            h1.style.position = h1.style.width = '';
            const got = { size, high: b.height, cut: all > b.width + 0.02, right: b.right, buttons: document.querySelector('.header-actions').getBoundingClientRect().left };
            h1.textContent = was;
            fitHostName();
            document.body.classList.remove('drawer-open');
            return got;
          }, name);
          await check(p, `${P} ${how}, ${width}px: the name ${name.slice(0, 20)} is on one line${whole ? ', whole' : ''}`, n.high < n.size * 2 && n.size >= 11 && n.cut === !whole && n.right <= n.buttons, JSON.stringify(n));
        }
      }
      await p.setViewportSize({ width: 402, height: 812 });
      await helpers(p).openWindow('e2e-shell');
      const at = await p.evaluate(() => {
        const b = (q) => { const r = document.querySelector(q).getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: r.left, right: r.right }; };
        return { header: b('.session-header'), terminal: b('#terminal-wrapper'), menu: b('#drawer-btn'), title: b('#session-title'), files: b('.btn-files') };
      });
      await check(p, `${P} ${how}: the header does not cover the terminal`, at.header.bottom <= at.terminal.top, JSON.stringify(at));
      await check(p, `${P} ${how}: its buttons are below the clock`, at.menu.top >= top + 4 && at.files.top >= top + 4, JSON.stringify(at));
      await check(p, `${P} ${how}: the name is between them`, at.title.left >= at.menu.right && at.title.right <= at.files.left && at.title.top < at.menu.bottom, JSON.stringify(at));
      const edge = () => p.evaluate(() => {
        const e = document.elementFromPoint(innerWidth / 2, 4), c = getComputedStyle(e), r = e.getBoundingClientRect();
        const end = (q) => Math.round(document.querySelector(q).getBoundingClientRect().bottom - innerHeight);
        return { id: e.id, fixed: c.position === 'fixed', color: c.backgroundColor, bar: getComputedStyle(document.querySelector('.session-header')).backgroundColor, wide: r.width === innerWidth, height: r.height, view: end('#session-view'), composer: end('#chat-view') };
      });
      if (app) {
        // What keeps iOS from blurring the top, and the strip at the bottom filled.
        const e = await edge();
        await check(p, `${P} ${how}: a solid strip of its own along the top`, e.id === 'top-edge' && e.fixed && e.wide && e.height >= Math.max(12, top) && e.height <= Math.max(12, top) + 1 && /^rgb\(/.test(e.color) && e.color === e.bar, JSON.stringify(e));
        // Below the page nothing is drawn: the message box ended up there once.
        const send = await p.evaluate(() => Math.round(innerHeight - document.querySelector('.chat-send').getBoundingClientRect().bottom));
        await check(p, `${P} ${how}: the message box is on the page, which it fills`, e.view === 0 && e.composer === 0 && send >= 0, JSON.stringify({ ...e, send }));
        const doc = await p.evaluate(() => {
          const asks = Math.round(document.documentElement.getBoundingClientRect().height - innerHeight);
          document.getElementById('chat-input').focus(); document.getElementById('chat-input').scrollIntoView();
          return { asks, scrolled: scrollY, body: Math.round(document.body.getBoundingClientRect().height - innerHeight) };
        });
        await check(p, `${P} ${how}: the document asks for the height of the screen, and does not scroll`, doc.asks === short && !doc.scrolled && !doc.body, JSON.stringify(doc));
      } else {
        await check(p, `${P} ${how}: no strip in a browser`, await p.evaluate(() => !document.getElementById('top-edge').getClientRects().length));
      }
      try { await p.screenshot({ path: path.join(OUT, `notch-${app ? 'app' : 'browser'}-${top}.png`) }); } catch (_) {}
      await p.close();
    }
    // An app that slept through an update: the connection is made again, and
    // the server names another version.
    const p = await ctx.newPage();
    let version = /name="uptelier-page" content="(\w+)"/.exec(await (await fetch(BASE)).text())[1], loads = 0;
    p.on('load', () => { loads++; });
    await p.route('**/api/reload-events*', (r) => r.fulfill({ contentType: 'text/event-stream', body: `retry: 200\nevent: version\ndata: ${version}\n\n` }));
    await p.goto(BASE);
    // (It opens the terminal that was open last.)
    await p.waitForFunction(() => currentSession !== null && !document.getElementById('chat-view').hidden, null, { timeout: 15000 });
    await sleep(600);
    await p.fill('#chat-input', 'half a sentence');
    version = 'two';
    await sleep(1500);
    await check(p, 'update: an open page is not reloaded while something is being written', loads === 1, String(loads));
    await p.fill('#chat-input', '');
    await check(p, 'update: and is once it is not', await waitFor(() => loads === 2, 6000), String(loads));
    await sleep(1500);
    await check(p, 'update: once', loads === 2, String(loads));
  } finally {
    await ctx.close();
  }
};

// ---- a phone on its side ------------------------------------------------------
// The whole app turns. What is around the messages is one row then, clear of the
// notch, and an agent's page gets the width.
scenarios.landscape = async (page, h, w) => {
  if (AGENTS.length) return;
  const P = 'landscape:';
  const ctx = await page.context().browser().newContext({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  try {
    const p = await ctx.newPage(), cdp = await ctx.newCDPSession(p).catch(() => null); // Chromium only
    if (!cdp) return;
    await p.addInitScript(() => {
      try { localStorage.setItem('hb.chatView', '1'); } catch (_) {}
      const vv = new EventTarget();
      for (const [k, get] of Object.entries({ offsetTop: () => 0, offsetLeft: () => 0, pageTop: () => 0, pageLeft: () => 0, scale: () => 1, width: () => innerWidth, height: () => innerHeight - (window.__kb || 0) })) Object.defineProperty(vv, k, { get });
      Object.defineProperty(window, 'visualViewport', { get: () => vv });
      window.keyboard = (px) => { window.__kb = px; vv.dispatchEvent(new Event('resize')); };
    });
    const turn = async (width, height, side = 0, bottom = 0) => {
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, topMax: 0, bottom, bottomMax: bottom, left: side, leftMax: side, right: side, rightMax: side } });
      await p.setViewportSize({ width, height });
      await sleep(700);
    };
    const upright = () => turn(402, 874, 0, 34), side = () => turn(874, 402, 62, 21);
    await p.goto(BASE);
    await p.waitForSelector('.window-title', { state: 'attached', timeout: 15000 });
    const q = helpers(p), x = await freshWindow(page, h, w);
    await paste(x.i, NODE('fake-agent.js'));
    await page.evaluate(() => goBack()); // (the size is the phone's)
    await p.waitForFunction((n) => [...document.querySelectorAll('.window-title')].some((e) => e.textContent === n), x.name, { timeout: 10000 });
    await q.openWindow(x.name);
    await waitFor(async () => (await q.target()) === 'agent', 8000);
    // (Terminals of other tests may need somebody: that takes a row of its own.)
    await p.evaluate(() => { hideNeed(); Object.assign(window, { banner: showNeed, noBanner: hideNeed, showNeed: () => {}, hideNeed: () => {} }); });

    // What is in view, and where.
    const look = () => p.evaluate(() => {
      const box = (e) => { const r = e.getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom) }; };
      const up = (e) => e.getClientRects().length > 0, el = (id) => document.getElementById(id);
      const row = [...document.querySelectorAll('#agent-elsewhere .key-pad button, #chat-mode, #chat-attach, #chat-input, .chat-send')].filter(up).map(box).sort((a, b) => a.l - b.l);
      const keys = up(el('chat-keys')) ? box(el('chat-keys')) : null, sc = box(el('chat-scroll'));
      if (keys) row.unshift(keys);
      const t = nativeTerm.term, lines = [...document.querySelectorAll('#chat-live .chat-line')].filter((e) => { const r = e.getBoundingClientRect(); return e.textContent.trim() && r.top >= sc.t - 1 && r.bottom <= sc.b + 1; }).map((e) => e.textContent);
      return {
        size: `${t.cols}x${t.rows}`, row, lines, messages: sc.b - sc.t, header: up(document.querySelector('.session-header')),
        end: innerHeight - (window.__kb || 0) - box(el('chat-composer')).b, field: box(el('chat-input')).r - box(el('chat-input')).l,
        oneRow: Math.max(...row.map((r) => r.b)) - Math.min(...row.map((r) => r.t)) <= 46, apart: row.every((r, i) => !i || r.l >= row[i - 1].r),
        clear: row.every((r) => r.l >= 62 && r.r <= innerWidth - 62), top: document.elementFromPoint(innerWidth / 2, innerHeight / 3).closest('#chat-view') !== null,
      };
    });
    await upright();
    await setText(p, '/stats'); await sleep(300); await sendIt(p);
    await p.evaluate(() => document.activeElement.blur());
    const pad = () => p.evaluate(() => document.querySelector('[data-pad="esc"]').getClientRects().length > 0);
    await check(p, `${P} upright an agent's page in two columns is cut off`, await waitFor(pad, 6000) && /Longest streak: ?2?1?…|Longest s\w*…/.test(await q.screen()), await q.screen());
    await side();
    const whole = async () => { const s = await q.screen(); return /Longest session: 16d 1h 12m/.test(s) && /Total tokens: 51\.3m/.test(s) && !s.includes('…'); };
    await check(p, `${P} on its side all of it is there`, await waitFor(whole, 5000), await q.screen());
    await sleep(900);
    let v = await look();
    await check(p, `${P} ... and in view at once`, v.top && ['Favorite model', 'Active days', 'Most active day', 'Esc to cancel'].every((t) => v.lines.some((l) => l.includes(t))), JSON.stringify(v));
    await check(p, `${P} the keys and the message box are one row, clear of the notch`, v.row.length >= 8 && v.oneRow && v.apart && v.clear && v.end === 0 && v.field >= 120, JSON.stringify(v));
    await upright();
    await p.waitForTimeout(500);
    await check(p, `${P} and back`, await pad() && (await q.screen()).includes('…') && (await look()).end === 0, await q.screen());
    await side(); await waitFor(whole, 5000);
    await p.tap('[data-pad="esc"]');
    await waitFor(async () => !(await pad()), 5000); await sleep(500);
    for (const [what, width, height, ins] of [['an iPhone', 874, 402, 62], ['the largest', 956, 440, 62], ['a small one', 667, 375, 0], ['an Android phone', 800, 312, 0]]) {
      await turn(width, height, ins, ins ? 21 : 0);
      v = await look();
      await check(p, `${P} ${what}: one row, most of the page for the messages`, v.oneRow && v.apart && (!ins || v.clear) && v.end === 0 && v.field >= 120 && v.messages > height * 0.6, JSON.stringify(v));
      await check(p, `${P} ${what}: the list is a drawer`, await p.evaluate(() => !wideScreen() && document.querySelector('#drawer-btn').getClientRects().length > 0 && document.getElementById('session-view').getBoundingClientRect().left === 0));
    }
    // The keyboard takes half of it.
    await side();
    const was = (await look()).size;
    await p.tap('#chat-input'); await p.evaluate(() => keyboard(209)); await sleep(700);
    v = await look();
    await check(p, `${P} keyboard up: the message box is on it, the header gives its room`, v.end === 0 && v.oneRow && !v.header && v.messages >= 130, JSON.stringify(v));
    await p.evaluate((i) => banner({ ...lastWindows.find((y) => y.index !== i) || lastWindows[0], status: 'asking', since: 1 }), x.i); await sleep(300);
    const need = () => p.evaluate(() => [!document.getElementById('need-banner').hidden, document.getElementById('need-banner').getClientRects().length > 0, document.getElementById('session-view').getBoundingClientRect().top]);
    const [there, seen, top] = await need(), less = await look();
    await check(p, `${P} ... and so does word of another terminal`, there && !seen && top === 0 && less.messages === v.messages && less.end === 0, JSON.stringify([there, seen, top, less.messages, v.messages]));
    await check(p, `${P} ... and the agent does not draw everything again`, v.size === was && +was.split('x')[1] >= 30, JSON.stringify([was, v.size]));
    await setText(p, '/'); await waitFor(() => p.evaluate(() => !document.getElementById('chat-suggest').hidden), 4000); await sleep(300);
    v = await look();
    await check(p, `${P} ... commands to pick from leave the message box in view`, v.end === 0 && v.oneRow, JSON.stringify(v));
    await clearComposer(p);
    await p.evaluate(() => { document.activeElement.blur(); keyboard(0); }); await sleep(600);
    const [, back, under] = await need();
    await check(p, `${P} keyboard gone: the header is back, and that word`, (await look()).header && back && under > 30, JSON.stringify([back, under]));
    await p.evaluate(() => noBanner()); await sleep(200);
    // Turned while typing. An iPhone can go on telling the height of the keyboard
    // from before the turn, in a page of the new height, with none on the screen.
    const ends = () => p.evaluate(() => ({ gap: Math.round(innerHeight - document.getElementById('chat-composer').getBoundingClientRect().bottom), header: document.querySelector('.session-header').getClientRects().length > 0, kb: window.__kb || 0 }));
    for (const [what, tall, low, high, flat] of [['an iPhone', 874, 402, 337, 209], ['the largest', 956, 440, 346, 218]]) {
      const N = `${P} ${what} turned while typing:`, to = (sideways) => turn(sideways ? tall : low, sideways ? low : tall, sideways ? 62 : 0, sideways ? 21 : 34);
      await to(false); await p.tap('#chat-input'); await p.evaluate((h) => keyboard(h), high); await sleep(400);
      let e = await ends();
      await check(p, `${N} upright the message box is on the keyboard`, e.gap === high, JSON.stringify(e));
      await to(true); e = await ends();
      await check(p, `${N} the height of the keyboard that was there is not kept`, e.gap === 0 && e.header, JSON.stringify(e));
      await p.evaluate((h) => keyboard(h), flat); await sleep(400); e = await ends();
      await check(p, `${N} the one that comes up is made room for`, e.gap === flat && !e.header, JSON.stringify(e));
      await to(false); e = await ends();
      await check(p, `${N} upright again, nor is that one's`, e.gap === 0 && e.header, JSON.stringify(e));
      await p.evaluate((h) => keyboard(h), high); await sleep(400); e = await ends();
      await check(p, `${N} ... and then the message box is on the keyboard`, e.gap === high, JSON.stringify(e));
      // It goes, and nothing says so but the new size of the page.
      await p.evaluate(() => { window.__kb = 0; }); await to(true); e = await ends();
      await check(p, `${N} gone without a word, the message box is at the end`, e.gap === 0 && e.header, JSON.stringify(e));
      await p.evaluate(() => { document.activeElement.blur(); keyboard(0); }); await sleep(300);
    }
    // (Android: the page itself gets shorter, and it stays upright.)
    await turn(390, 330);
    await p.tap('#chat-input'); await sleep(500);
    await check(p, `${P} upright with the keyboard up is not on its side`, await p.evaluate(() => !SIDEWAYS.matches && document.querySelector('.session-header').getClientRects().length > 0));
    await turn(1180, 820);
    await check(p, `${P} a tablet has the list beside it`, await p.evaluate(() => wideScreen() && !SIDEWAYS.matches && document.getElementById('session-view').getBoundingClientRect().left === 320));
    // What is being read stays, also where the browser doesn't see to it (Safari).
    await upright();
    const events = [];
    for (let i = 0; i < 60; i++) events.push({ k: i % 2 ? 'text' : 'user', text: `Message ${i}: ${'some words that are broken elsewhere when the page is wider, '.repeat(1 + i % 4)}` });
    await p.route(/\/api\/chat\/[^/]+\/\d+\?/, (r) => r.fulfill({ json: { available: true, agent: 'claude', sid: 'e2e', offset: 100, events: +new URL(r.request().url()).searchParams.get('offset') === 100 ? [] : events, more: false } }).catch(() => {}));
    await p.addStyleTag({ content: '* { overflow-anchor: none !important; }' });
    await p.evaluate(() => goBack()); await q.openWindow(x.name);
    await waitFor(() => p.evaluate(() => document.querySelectorAll('#cc-transcript > *').length > 40), 8000); await sleep(800);
    const at = () => p.evaluate(() => { const top = document.getElementById('chat-scroll').getBoundingClientRect().top; const e = [...document.querySelectorAll('#cc-transcript > *')].find((n) => n.getBoundingClientRect().bottom > top + 1); return (/Message \d+/.exec(e && e.textContent) || [''])[0]; });
    await p.evaluate(() => { const sc = document.getElementById('chat-scroll'); sc.dispatchEvent(new Event('touchstart')); sc.scrollTop = sc.scrollHeight * 0.4; }); await sleep(500);
    const read = [await at()];
    await side(); read.push(await at());
    await upright(); read.push(await at());
    await check(p, `${P} turned in the middle of a conversation, the same message is at the top`, /\d/.test(read[0]) && new Set(read).size === 1, JSON.stringify(read));
  } finally { await ctx.close(); }
};

// ---- where the text goes ------------------------------------------------------
// The label names it at all times, and nothing is delivered anywhere else.
// Each block uses a window of its own.
let winN = 0;
async function freshWindow(page, h, w, first) {
  const name = `e2e-t${++winN}`;
  const i = await newWindow(name);
  await sleep(500);
  if (first) { await paste(i, first); await sleep(500); }
  // The list shows it on its next refresh.
  await page.evaluate(() => { if (currentSession !== null) goBack(); });
  await page.waitForFunction((n) => [...document.querySelectorAll('.window-title')].some((e) => e.textContent === n), name, { timeout: 10000 });
  await h.openWindow(name);
  await waitFor(async () => (await h.target()) !== null, 4000);
  return { i, name, cap: () => capture(i) };
}
const labelIs = (h, re, ms = 5000) => waitFor(async () => re.test(await h.label()), ms, 60);
const sendIt = (page) => page.tap('.chat-send');
const setText = (page, v) => page.evaluate((v) => { const n = document.getElementById('chat-input'); n.focus(); n.value = v; n.dispatchEvent(new Event('input', { bubbles: true })); }, v);
const NODE = (f) => `node ${path.join(ROOT, 'e2e', f)}`;
// (A click would put the caret in the middle of the text.)
const caretEnd = (page) => page.evaluate(() => { const n = document.getElementById('chat-input'); n.focus(); n.setSelectionRange(n.value.length, n.value.length); });
const settledShell = (page, h) => waitFor(async () => (await h.target()) === 'shell' && !(await page.evaluate(() => !!chat.shellBusy)), 6000);

scenarios.program_input = async (page, h, w) => {
  if (WIN) return;
  const P = 'program:';
  const x = await freshWindow(page, h, w);
  await check(page, `${P} a shell is labelled as one`, /^Shell/.test(await h.label()), await h.label());
  const look = () => page.evaluate(() => { const v = document.getElementById('chat-view'), i = document.getElementById('chat-input'); return { t: v.dataset.target, send: document.querySelector('.chat-send').textContent, font: getComputedStyle(i).fontFamily, mark: getComputedStyle(document.querySelector('.chat-mark'), '::before').content, cap: i.getAttribute('autocapitalize') }; });
  const sh = await look();
  await check(page, `${P} ... and looks like one`, sh.send === 'Run' && sh.mark === '"$"' && /mono/i.test(sh.font) && sh.cap === 'none', JSON.stringify(sh));
  await h.type('ls');
  await check(page, `${P} the label stays while typing`, await page.locator('#chat-mode').isVisible() && /^Shell/.test(await h.label()));
  await clearComposer(page);

  // A question from a running program is answered by default.
  await h.type(`python3 -c "n=input('Name: '); print('hello', n.upper())"`);
  await sendIt(page);
  await check(page, `${P} the program is named`, await labelIs(h, /^Input to python3$/), await h.label());
  await h.type('bob');
  await sendIt(page);
  await check(page, `${P} the answer reaches it`, await waitFor(async () => /hello BOB/.test(await x.cap()), 4000), await x.cap());
  await check(page, `${P} nothing was queued`, (await h.pending()).length === 0, JSON.stringify(await h.pending()));
  await check(page, `${P} back to the shell`, await labelIs(h, /^Shell/), await h.label());

  // Output that ends like a prompt, and a builtin that reads (the shell
  // itself is in front): a queued command is not typed into it.
  await settledShell(page, h);
  await h.type(`printf 'Downloading 45%%'; read a; echo "prog got <$a>"`);
  await sendIt(page);
  await check(page, `${P} "45%" is not a prompt`, await labelIs(h, /^Input to printf$/), await h.label());
  await h.type('echo queued-ok');
  await page.click('#chat-queue-btn');
  await sleep(3500);
  await check(page, `${P} the queued command waits`, !/prog got/.test((await x.cap()).split('\n').slice(-2).join('\n')) && (await h.pending()).length === 1, await x.cap());
  await h.type('answer'); await sendIt(page);
  await check(page, `${P} ... the answer goes to the program, then it runs`,
    await waitFor(async () => { const c = await x.cap(); return /prog got <answer>/.test(c) && /\nqueued-ok/.test(c); }, 6000), await x.cap());
};

scenarios.password = async (page, h, w) => {
  if (WIN) return;
  const P = 'password:';
  const x = await freshWindow(page, h, w);
  await h.type(`read -s -p "Password: " x; echo; echo "len \${#x}"`.replace('-s -p "Password: " x', fs.existsSync('/bin/zsh') && /zsh/.test(SHELL) ? '-s "x?Password: "' : '-s -p "Password: " x'));
  await sendIt(page);
  await check(page, `${P} the field turns into a masked one`, await waitFor(() => page.evaluate(() => { const s = document.getElementById('chat-secret'); return !s.hidden && s.type === 'password' && document.getElementById('chat-input').hidden; }), 4000), await h.label());
  await check(page, `${P} labelled`, /^Password/.test(await h.label()), await h.label());
  await check(page, `${P} it has the focus`, (await h.focused()) === 'chat-secret', await h.focused());
  await page.keyboard.type('hunter2', { delay: 20 });
  await sleep(500);
  const seen = await page.evaluate(() => document.getElementById('chat-view').innerText + JSON.stringify({ ...sessionStorage }) + JSON.stringify([...chat.recs.values()]));
  await check(page, `${P} shown and kept nowhere`, !/hunter2/.test(seen));
  if (process.env.E2E_SHOTS) await page.screenshot({ path: path.join(OUT, 'password.png') });
  await page.keyboard.press('Enter');
  await check(page, `${P} it reaches the program`, await waitFor(async () => /len 7/.test(await x.cap()), 4000), await x.cap());
  await sleep(500);
  const after = await page.evaluate(() => document.getElementById('chat-view').innerText + JSON.stringify({ ...sessionStorage }) + document.getElementById('chat-secret').value + document.getElementById('chat-input').value);
  await check(page, `${P} no trace of it afterwards`, !/hunter2/.test(after) && !/hunter2/.test(await x.cap()));
  await check(page, `${P} the shell's composer is back, focused`, await waitFor(() => page.evaluate(() => !document.getElementById('chat-input').hidden && document.activeElement.id === 'chat-input'), 4000) && /^Shell/.test(await h.label()), await h.label());
};

scenarios.fullscreen = async (page, h, w) => {
  if (WIN) return;
  const P = 'fullscreen:';
  const x = await freshWindow(page, h, w);
  await h.type(`less ${path.join(ROOT, 'README.md')}`);
  await sendIt(page);
  await check(page, `${P} it says to use the terminal`, await labelIs(h, /^less: use the terminal$/), await h.label());
  await page.evaluate(() => { const n = document.getElementById('chat-input'); n.value = 'ls -la'; return chatSend(); });
  await sleep(500);
  await check(page, `${P} text is not typed into it as keys`, !/ls -la|log file/i.test(await x.cap()), await x.cap());
  await check(page, `${P} the terminal opens instead`, !(await page.evaluate(() => chatActive())));
  await page.evaluate(() => nativeTerm.term.focus());
  await page.keyboard.type('q');
  await check(page, `${P} the chat view returns when it ends`, await waitFor(() => page.evaluate(() => chatActive()), 5000)
    || !(await page.evaluate(() => !!nativeTerm.pane)), 'no pane feed: stays in the terminal');
  await page.evaluate(() => { if (!chatActive()) toggleChatView(); });
  await clearComposer(page);
};

scenarios.leftover = async (page, h, w) => {
  if (WIN) return;
  const P = 'agent-exit:';
  const x = await freshWindow(page, h, w);
  // It dies while a message is being written.
  await h.type(`timeout --foreground 5 ${NODE('fake-agent.js')}`);
  await sendIt(page);
  await waitFor(async () => (await h.target()) === 'agent', 5000);
  await h.type('Please look at the tests');
  await waitFor(async () => (await h.target()) === 'shell', 12000);
  await check(page, `${P} the label turns to the shell`, await labelIs(h, /^Shell/), await h.label());
  await caretEnd(page);
  await page.keyboard.type('; echo LEAKED-$((40+2))', { delay: 20 });
  await sleep(500);
  await check(page, `${P} nothing of it is on the shell's line`, !/LEAKED|Please look/.test((await x.cap()).split('\n').pop()), await x.cap());
  await sendIt(page);
  await sleep(700);
  await check(page, `${P} Send does not run it`, !/LEAKED-42/.test(await x.cap()), await x.cap());
  const bar = await page.evaluate(() => { const b = document.getElementById('chat-confirm'); return b.hidden ? '' : b.innerText; });
  await check(page, `${P} it asks`, /written as a message to/.test(bar) && /Run in/.test(bar), bar);
  if (process.env.E2E_SHOTS) await page.screenshot({ path: path.join(OUT, 'confirm.png') });
  await page.tap('#chat-confirm-go');
  await check(page, `${P} ... and runs all of it once told to`, await waitFor(async () => /LEAKED-42/.test(await x.cap()), 4000), await x.cap());
  await check(page, `${P} the composer is empty again`, await waitFor(async () => (await h.val()) === '' && page.evaluate(() => document.getElementById('chat-confirm').hidden), 2000),
    await page.evaluate(() => [document.getElementById('chat-confirm').hidden, document.getElementById('chat-confirm').innerText])); // the screen can be ahead of the page

  // Suspended: its box stays on the screen, the shell is under it.
  await settledShell(page, h);
  await h.type(NODE('fake-inline-agent.js'));
  await sendIt(page);
  await check(page, `${P} an inline agent is recognised`, await waitFor(async () => (await h.target()) === 'agent', 8000), await h.label());
  await h.type('hello agent'); await sleep(300); await sendIt(page);
  await waitFor(async () => /MSG<hello agent>/.test(await x.cap()), 4000);
  await api(`/api/key/${S}/${x.i}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: 'C-z' }) });
  await check(page, `${P} suspended, its leftover box fools nobody`, await labelIs(h, /^Shell/, 6000), await h.label());
  await check(page, `${P} the prompt under the box is on screen`, await page.evaluate(() => /Stopped|suspended/i.test(document.getElementById('chat-live').textContent)));
  await sleep(500);
  await h.type('echo in-the-$((1+1))-shell'); await sleep(300); await sendIt(page);
  await check(page, `${P} commands run in the shell, as commands`, await waitFor(async () => /in-the-2-shell/.test(await x.cap()), 4000), await x.cap());
  await clearComposer(page);
  await h.type('kill %1'); await sendIt(page);
};

scenarios.queue = async (page, h, w) => {
  if (WIN) return;
  const P = 'queue:';
  const x = await freshWindow(page, h, w);
  const other = 'e2e-shell';
  const q = async (t) => { await setText(page, t); await page.click('#chat-queue-btn'); };
  // Queued behind an agent's start: never delivered to the agent.
  await h.type('sleep 2'); await sendIt(page);
  await labelIs(h, /^Input to sleep/);
  await q(NODE('fake-inline-agent.js'));
  await q('echo for-the-$((2+3))-shell');
  await check(page, `${P} the agent starts from the queue`, await waitFor(async () => (await h.target()) === 'agent', 12000), await h.label());
  await sleep(1500);
  await check(page, `${P} the next command is not sent to it`, !/MSG</.test(await x.cap()) && (await h.pending()).length === 1, await x.cap());
  await check(page, `${P} ... and says what it waits for`, /Queued for the shell/.test((await h.pending()).join()), JSON.stringify(await h.pending()));
  if (process.env.E2E_SHOTS) await page.screenshot({ path: path.join(OUT, 'queue.png') });
  await h.type('/exit'); await sleep(300); await sendIt(page);
  await check(page, `${P} it runs when the shell is back`, await waitFor(async () => /for-the-5-shell/.test(await x.cap()), 8000), await x.cap());

  // It outlives looking at another window, and so does the draft.
  await settledShell(page, h);
  await h.type('sleep 9'); await sendIt(page);
  await labelIs(h, /^Input to sleep/);
  await q('echo QQ-$((3+4))');
  await setText(page, 'line one\nline two');
  await h.openWindow(other);
  await check(page, `${P} neither shows in another window`, (await h.val()) === '' && (await h.pending()).length === 0, JSON.stringify([await h.val(), await h.pending()]));
  await h.openWindow(x.name);
  await check(page, `${P} the draft is back`, (await h.val()) === 'line one\nline two', JSON.stringify(await h.val()));
  await check(page, `${P} the queue is back`, /QQ-/.test((await h.pending()).join()), JSON.stringify(await h.pending()));
  await check(page, `${P} ... and runs once the command is done`, await waitFor(async () => /QQ-7/.test(await x.cap()), 12000), await x.cap());
  await clearComposer(page);
  await setText(page, 'echo a\necho b');
  await sleep(600);
  await page.reload();
  await page.waitForSelector('.window-name', { state: 'attached' });
  await h.openWindow(x.name);
  await check(page, `${P} a draft for the shell survives a reload`, (await h.val()) === 'echo a\necho b', JSON.stringify(await h.val()));
  await clearComposer(page);

  // Its time to live starts when it is sent, not when it is queued.
  await settledShell(page, h);
  await h.type('sleep 60'); await sendIt(page);
  await labelIs(h, /^Input to sleep/);
  await q('echo should-not-run');
  await check(page, `${P} no expiry while it waits`, await page.evaluate(() => !document.querySelector('.chat-queued')._timer));
  await h.key('ctrl-c');
  await check(page, `${P} ^C clears it too`, await waitFor(async () => (await h.pending()).length === 0, 2000));
  await sleep(1500);
  await check(page, `${P} ... and it does not run`, !/\nshould-not-run/.test(await x.cap()), await x.cap());
};

scenarios.prompts = async (page, h, w) => {
  if (WIN) return;
  const P = 'prompts:';
  for (const [name, ps1] of [['oh-my-zsh', '➜  ~ '], ['unknown', '~~ box ~~ ']]) {
    const x = await freshWindow(page, h, w, `PS1='${ps1}'; clear`);
    for (const n of [1, 2, 3]) {
      await h.type(`echo cmd-$((${n}*11))`); await sleep(150); await sendIt(page);
      const ran = await waitFor(async () => new RegExp(`cmd-${n * 11}`).test(await x.cap()), 4000);
      await check(page, `${P} ${name}: command ${n} runs`, ran, JSON.stringify(await h.pending()) + await x.cap());
    }
    await check(page, `${P} ${name}: nothing stays queued`, (await h.pending()).length === 0);
  }
};

// The shell's line: found again whatever happened to it.
scenarios.line = async (page, h, w) => {
  if (WIN) return;
  const P = 'line:';
  const lastCmd = async (x) => (await x.cap()).trimEnd().split('\n').slice(-3).join('\n');
  // A draft that wraps is found on return; a new command is not added to it.
  const x = await freshWindow(page, h, w, `PS1='user@macbook-pro:~/src/hearth# '; clear`);
  await h.type('echo rm-rf-build'); await sleep(600);
  await h.openWindow('e2e-links');
  const ih = await page.evaluate(() => document.getElementById('chat-input').getBoundingClientRect().height);
  await check(page, `${P} the empty composer keeps its height after a switch`, ih > 30, String(ih));
  await h.openWindow(x.name);
  await check(page, `${P} a wrapped draft comes back`, await waitFor(async () => (await h.val()) === 'echo rm-rf-build', 3000), JSON.stringify(await h.val()));
  await waitFor(() => page.evaluate(() => !!chat.link), 3000);
  await clearComposer(page); await sleep(300);
  await h.type('echo only-this'); await sleep(200); await sendIt(page);
  await check(page, `${P} the next command stands alone`, await waitFor(async () => /\nonly-this\n/.test(await x.cap()), 4000), await lastCmd(x));

  // Another width: the line is still read right (Tab).
  await settledShell(page, h);
  await h.type(`cat ${path.join('e2e', 'fake-ag')}`.replace('cat ', `cd ${ROOT}; cat `)); await sleep(500);
  const vp = page.viewportSize();
  await page.setViewportSize({ width: vp.width + 70, height: vp.height });
  await sleep(1200);
  await h.key('tab');
  const want = `cd ${ROOT}; cat e2e/fake-agent.js `;
  await check(page, `${P} Tab after a wider window`, await waitFor(async () => (await h.val()) === want, 4000), JSON.stringify(await h.val()));
  await page.setViewportSize(vp);
  await sleep(1200);
  await caretEnd(page);
  await page.keyboard.type('| head -2 | wc -', { delay: 20 }); await page.keyboard.type('l', { delay: 20 });
  await sleep(300); await sendIt(page);
  await check(page, `${P} ... and the whole command is intact after a narrower one`, await waitFor(async () => /\n\s*2\n/.test(await x.cap()), 4000), (await x.cap()).trimEnd().split('\n').filter((l) => /cat|head|wc/.test(l)).join('\n'));

  // A literal tab is text, not a completion.
  await settledShell(page, h);
  await setText(page, 'echo "a\tb" | od -c | head -1'); await sleep(400); await sendIt(page);
  await check(page, `${P} a pasted tab arrives as a tab`, await waitFor(async () => /a\s+\\t\s+b/.test(await x.cap()), 4000), await lastCmd(x));
};

// Phone and desk on the same line.
scenarios.shared_line = async (page, h, w) => {
  if (WIN) return;
  const P = 'shared:';
  const x = await freshWindow(page, h, w);
  const { WebSocket: WS } = { WebSocket: require('ws') };
  const desk = new WS(`ws://127.0.0.1:${PORT}/ws/term/${S}/${x.i}?cols=120&rows=30`);
  await new Promise((r) => desk.once('open', r));
  const deskType = (s) => desk.send(Buffer.from(s));
  try {
    await h.type('echo fromphone'); await sleep(700);
    deskType(' plusdesk\r');
    await waitFor(async () => /\nfromphone plusdesk/.test(await x.cap()), 4000);
    await sleep(900);
    await caretEnd(page);
    await page.keyboard.type(' -extra', { delay: 20 }); await sleep(300); await sendIt(page);
    await check(page, `${P} a line the desk sent: the phone's text runs whole, not its tail`,
      // (tmux's capture joins the two rows after a change of width)
      await waitFor(async () => /(?:\n|-extra)fromphone -extra/.test(await x.cap()), 4000), await x.cap());
    await settledShell(page, h);
    await h.type('echo second-one'); await sleep(700);
    deskType('\x15echo deskonly\r');
    await waitFor(async () => /\ndeskonly/.test(await x.cap()), 4000);
    await sleep(900);
    await sendIt(page);
    await check(page, `${P} a line the desk replaced: Send still runs the phone's command`,
      await waitFor(async () => /\nsecond-one/.test(await x.cap()), 4000), await x.cap());
    // Half a command typed at the desk shows up in the empty composer.
    await settledShell(page, h);
    await page.evaluate(() => document.activeElement.blur());
    deskType('echo half');
    await check(page, `${P} a half-typed line is shown, not typed after`, await waitFor(async () => (await h.val()) === 'echo half', 4000), JSON.stringify(await page.evaluate(() => ({ v: chatEl('chat-input').value, prompt: chat.prompt, before: lineBefore(), t: chat.target, busy: chat.shellBusy, link: !!chat.link, off: chat.linkOff, dirty: chat.dirty, act: document.activeElement.id }))));
    deskType('-done\r');
    await check(page, `${P} ... and goes when the desk sends it`, await waitFor(async () => (await h.val()) === '', 4000), JSON.stringify(await h.val()));
  } finally { desk.close(); }
};

// What only the server can know, when it says it ({type:'pane'}).
scenarios.feed = async (page, h, w) => {
  if (WIN) return;
  const P = 'feed:';
  const x = await freshWindow(page, h, w);
  if (!(await waitFor(() => page.evaluate(() => !!(nativeTerm.pane && nativeTerm.pane.fg)), 3000))) return; // a server without it
  await check(page, `${P} the shell by name`, await labelIs(h, /^Shell · \w*sh$/), await h.label());
  // Echo off without a word a screen reader could go by.
  await h.type(`printf 'Code> '; stty -echo; head -1 | wc -c; stty echo`);
  await sendIt(page);
  await check(page, `${P} hidden input is a password whatever it is called`, await waitFor(async () => (await h.target()) === 'password', 4000), await h.label());
  await page.keyboard.type('sesame'); await page.keyboard.press('Enter');
  await check(page, `${P} ... and arrives`, await waitFor(async () => /\b7\b/.test((await x.cap()).split('Code>').pop()), 4000), await x.cap());
  await settledShell(page, h);
  // A prompt that looks like nothing, and output that looks like one.
  await h.type(`sleep 3; printf 'x$ '; sleep 3`); await sendIt(page);
  await sleep(4200);
  await check(page, `${P} output like a prompt is no shell`, (await h.target()) === 'program', await h.label());
  await page.click('#chat-queue-btn', { trial: true, timeout: 500 }).catch(() => {});
  await settledShell(page, h);
  // The desk starts and leaves something: the label follows.
  await paste(x.i, 'cat');
  await check(page, `${P} a program started at the desk`, await labelIs(h, /^Input to cat$/), await h.label());
  await h.type('typed-here'); await sendIt(page);
  await check(page, `${P} ... gets the text`, await waitFor(async () => /typed-here\ntyped-here/.test(await x.cap()), 4000), await x.cap());
  await h.key('ctrl-c');
  await check(page, `${P} ... until it ends`, await labelIs(h, /^Shell/), await h.label());

  // What scrolled off can be read on every engine.
  await h.type('seq 1 200'); await sendIt(page);
  await settledShell(page, h);
  // (Someone scrolls up: on tmux that is when it is fetched again.)
  const mid = await page.evaluate(() => { const r = document.getElementById('chat-scroll').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  await page.mouse.move(...mid);
  for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, -200); await sleep(50); }
  const older = await waitFor(() => page.evaluate(() => /(^|\n)3\n4\n/.test(document.getElementById('chat-scroll').innerText.replace(/\n+/g, '\n'))), 5000);
  await check(page, `${P} output above the screen is there to scroll to`, older);
  await page.evaluate(() => { const s = document.getElementById('chat-scroll'); s.scrollTop = s.scrollHeight; });
  const once = await page.evaluate(() => (document.getElementById('chat-scroll').innerText.replace(/\n+/g, '\n').match(/\n172\n/g) || []).length);
  await check(page, `${P} ... once`, once === 1, String(once));

  // A pick belongs to its window, not to the next one with its number.
  await page.evaluate(() => { chat.mode = 'claude'; localStorage.setItem(MODE_KEY + chat.windowKey, JSON.stringify({ mode: 'claude' })); });
  await setText(page, 'echo draft of the first');
  const uid = await page.evaluate(() => chat.windowUid);
  await check(page, `${P} the window has an id of its own`, !!uid);
  await api(`/api/session/${S}/${x.i}`, { method: 'DELETE' });
  await waitFor(() => page.evaluate(() => currentSession === null || nativeTerm.ended), 5000);
  const y = await freshWindow(page, h, w);
  await check(page, `${P} the same number again`, y.i === x.i || ENGINE === 'tmux', `${x.i} ${y.i}`);
  await check(page, `${P} ... starts clean, as a shell`, /^Shell/.test(await h.label()) && (await h.val()) === '' && await page.evaluate(() => chat.mode === 'auto'), `${await h.label()} ${await h.val()}`);
};

scenarios.delivery = async (page, h, w, ctx) => {
  if (WIN) return;
  const P = 'delivery:';
  const a = await freshWindow(page, h, w);
  const b = await freshWindow(page, h, w);
  // A send that fails after switching windows stays with its own window.
  await h.openWindow(a.name);
  await page.route('**/api/paste/**', async (r) => { await sleep(1500); await r.abort(); });
  await setText(page, 'echo one\necho two');
  await sendIt(page);
  await sleep(200);
  await h.openWindow(b.name);
  await sleep(1800);
  await check(page, `${P} a failed send does not land in the open window`, (await h.val()) === '', JSON.stringify(await h.val()));
  await page.unroute('**/api/paste/**');
  await h.openWindow(a.name);
  await check(page, `${P} ... it waits in its own`, (await h.val()) === 'echo one\necho two', JSON.stringify(await h.val()));
  await clearComposer(page);

  // Sent while offline, and something else is in front once back online.
  if (await page.evaluate(() => !!(nativeTerm.pane && nativeTerm.pane.fg))) {
    await settledShell(page, h);
    ctx.proxy.dropAll();
    await sleep(150);
    await page.evaluate(() => { clearTimeout(nativeTerm.retryTimer); nativeTerm.retryTimer = -1; }); // stay offline
    await h.type('echo meant-for-the-shell'); await sleep(200); await sendIt(page);
    await paste(a.i, 'cat');
    await sleep(800);
    await page.evaluate(() => { nativeTerm.retryTimer = 0; ntReconnect(); });
    await check(page, `${P} offline input is given back, not typed into another program`,
      await waitFor(async () => (await h.val()) === 'echo meant-for-the-shell', 6000) && !/meant-for/.test(await a.cap()), `${JSON.stringify(await h.val())} ${await a.cap()}`);
    await clearComposer(page);
    await h.key('ctrl-c');
  }

  // Typed before the first connection is up.
  await page.evaluate(() => {
    const W = window.__W = window.WebSocket;
    window.WebSocket = class extends EventTarget {
      constructor(u) {
        super(); this.r = new W(u); this.up = false; this.r.binaryType = 'arraybuffer';
        const f = (t, e) => { const n = t === 'message' ? new MessageEvent(t, { data: e.data }) : new Event(t); this.dispatchEvent(n); if (this['on' + t]) this['on' + t](n); };
        this.r.onopen = (e) => setTimeout(() => { this.up = true; f('open', e); (this.b || []).forEach((m) => f('message', m)); }, 1500);
        this.r.onmessage = (e) => { if (this.up) f('message', e); else (this.b = this.b || []).push(e); };
        this.r.onclose = (e) => f('close', e);
      }
      get readyState() { return this.r.readyState > 1 ? this.r.readyState : this.up ? 1 : 0; }
      send(d) { this.r.send(d); }
      close() { this.r.close(); }
    };
    window.WebSocket.OPEN = 1;
  });
  await page.evaluate(([s, i]) => { goBack(); setTimeout(() => { closeDrawer(); openSession(s, i, 'early'); }, 50); }, [S, b.i]);
  await waitFor(() => page.evaluate(() => !!nativeTerm.term && chatActive()), 4000);
  await check(page, `${P} no guess before anything is known`, /Connecting/.test(await h.label()), await h.label());
  await page.evaluate(() => document.getElementById('chat-input').focus());
  await page.keyboard.type('echo early-$((5+5))');
  await sleep(2500);
  await page.keyboard.press('Enter');
  await check(page, `${P} text typed while connecting is delivered`, await waitFor(async () => /early-10/.test(await b.cap()), 4000), await b.cap());
  await settledShell(page, h);
  await h.type('echo again-$((6+6))'); await sleep(200); await page.keyboard.press('Enter');
  await check(page, `${P} ... and so is what follows`, await waitFor(async () => /again-12/.test(await b.cap()), 4000) && await page.evaluate(() => nativeTerm.queue.length === 0), await b.cap());
  await page.evaluate(() => { window.WebSocket = window.__W; });
};

// Quick, odd or unlucky: what a careful run never does.
scenarios.hostile = async (page, h, w, ctx) => {
  if (WIN) return;
  const P = 'hostile:';
  const FEED = () => page.evaluate(() => !!(nativeTerm.pane && nativeTerm.pane.fg));
  const x = await freshWindow(page, h, w);
  const { WebSocket: WS } = { WebSocket: require('ws') };
  const desk = new WS(`ws://127.0.0.1:${PORT}/ws/term/${S}/${x.i}?cols=120&rows=30`);
  await new Promise((r) => desk.once('open', r));
  const deskType = (s) => desk.send(Buffer.from(s));
  const has = (re, ms = 4000) => waitFor(async () => re.test(await x.cap()), ms);
  try {
    // Two commands on each other's heels: the second is typed whole, not as
    // the difference to the first, whose line is still on the screen.
    await settledShell(page, h);
    for (const c of ['echo heels-$((1+1))-a', 'echo heels-$((1+1))-b']) { await setText(page, c); if (/a$/.test(c)) await sleep(400); await page.evaluate(() => { chatSend(); }); }
    await check(page, `${P} two quick commands both run`, await has(/heels-2-a/) && await has(/heels-2-b/), await x.cap());
    await settledShell(page, h);
    const f = path.join(OUT, `same-${process.pid}`);
    for (let i = 0; i < 2; i++) { await setText(page, `echo x >> ${f}`); if (!i) await sleep(400); await page.evaluate(() => { chatSend(); }); }
    await sleep(1500);
    let n = 0; try { n = fs.readFileSync(f, 'utf8').trim().split('\n').length; fs.unlinkSync(f); } catch (_) {}
    await check(page, `${P} the same command twice runs twice`, n === 2, String(n));

    // The desk left its cursor at the start of a half-typed line.
    await settledShell(page, h);
    deskType('rm-nothing build\x01');
    await sleep(700);
    await h.type('echo mine-$((3+3))'); await sleep(300); await sendIt(page);
    await check(page, `${P} text right of the cursor does not end up behind ours`, await has(/\nmine-6\s*\n/), await x.cap());

    // A pager that stays on the normal screen takes keys, not text.
    await settledShell(page, h);
    await setText(page, `cd ${ROOT}; LESS=FRX PAGER=less git log`); await sendIt(page);
    await waitFor(async () => /:\s*$/.test(await x.cap()), 4000);
    await check(page, `${P} git's pager: use the terminal`, await labelIs(h, /use the terminal$/, 3000), await page.evaluate(() => JSON.stringify([lineBefore(), chat.target, nativeTerm.pane, chat.prompt])));
    await setText(page, 'ls -la');
    await sendIt(page); await sleep(1200);
    await check(page, `${P} ... which opens and stays`, !(await page.evaluate(() => chatActive())), await h.label());
    await page.evaluate(() => { setComposerText(''); nativeTerm.term.focus(); });
    await page.keyboard.type('q');
    await check(page, `${P} ... until it ends`, await waitFor(() => page.evaluate(() => chatActive()), 5000)
      || !(await page.evaluate(() => !!nativeTerm.pane)), 'no pane feed: stays in the terminal');
    await page.evaluate(() => { if (!chatActive()) toggleChatView(); });
    await clearComposer(page);

    // An answer meant for one program is not given to the next.
    if (await FEED()) {
      await settledShell(page, h);
      await setText(page, 'timeout --foreground 4 cat; head -1 | tr a-z A-Z'); await sendIt(page);
      await waitFor(async () => (await h.target()) === 'program', 4000);
      await sleep(1800);
      await h.type('for the first');
      const l0 = await h.label();
      await labelIs(h, /^Input to (head|tr)/, 8000);
      const l1 = await h.label();
      await sleep(900);
      await sendIt(page); await sleep(700);
      await check(page, `${P} a draft for one program asks before going to another (${l0} -> ${l1})`, l0 === l1 || !/FOR THE FIRST/.test(await x.cap()), await x.cap());
      await clearComposer(page); await h.key('ctrl-c');
    }
    // What an agent wrote stays on the screen after it exits: no agent.
    await settledShell(page, h);
    await setText(page, `clear; printf 'Welcome to Claude Code\\n> fix it\\n* Thinking… (12s · esc to interrupt)\\n  ? for shortcuts  auto-accept edits on · 12%% context left\\n'; python3 -c "print(input('Name: ').upper())"`); await sendIt(page);
    await check(page, `${P} words of an agent do not make one`, await labelIs(h, /^Input to \w/), await h.label());
    await sleep(1500);
    await check(page, `${P} ... nor later`, /^Input to \w/.test(await h.label()), await h.label());
    await h.type('ann'); await sendIt(page);
    await check(page, `${P} ... the program gets its answer`, await has(/ANN/), await x.cap());
  } finally { desk.close(); }
};

// An agent's window whose screen is slow to come: its conversation shows, not
// the notice of an agent that has just started.
scenarios.slow_open = async (page, h, w) => {
  const P = 'slow open:';
  await page.evaluate(() => { if (currentSession !== null) goBack(); });
  await page.evaluate(() => {
    const add = window.__add = WebSocket.prototype.addEventListener;
    WebSocket.prototype.addEventListener = function (t, f, o) { return add.call(this, t, t !== 'message' ? f : (e) => setTimeout(() => f(e), 900), o); };
    window.__notice = false;
    window.__watch = setInterval(() => { if (document.getElementById('chat-view').classList.contains('cc-mode')) window.__notice = true; }, 50);
  });
  await h.openWindow('e2e-agent2');
  await check(page, `${P} recognised`, await waitFor(async () => (await h.target()) === 'agent', 6000), await h.label());
  await sleep(4000);
  await check(page, `${P} the conversation is not hidden behind "is ready"`, !(await page.evaluate(() => { clearInterval(window.__watch); return window.__notice; })));
  await page.evaluate(() => { WebSocket.prototype.addEventListener = window.__add; });
};

// Two phones on one window, and a shell started inside the shell.
scenarios.two_phones = async (page, h, w) => {
  if (WIN) return;
  const P = 'two phones:';
  const x = await freshWindow(page, h, w);
  const has = (re, ms = 4000) => waitFor(async () => re.test(await x.cap()), ms);
  const page2 = await page.context().newPage();
  const h2 = helpers(page2);
  try {
    await page2.addInitScript(() => { try { localStorage.setItem('hb.chatView', '1'); } catch (_) {} });
    await page2.goto(BASE);
    await page2.waitForFunction((n) => [...document.querySelectorAll('.window-title')].some((e) => e.textContent === n), x.name, { timeout: 10000 });
    await h2.openWindow(x.name);
    await waitFor(async () => (await h2.target()) === 'shell', 4000);
    await page2.evaluate(() => document.activeElement.blur());
    await h.type('echo from-one'); await sleep(300);
    await check(page, `${P} what one types the other shows`, await waitFor(async () => (await h2.val()) === 'echo from-one', 4000), JSON.stringify(await h2.val()));
    await sendIt(page);
    await check(page, `${P} ... until it is sent`, await has(/\nfrom-one/) && await waitFor(async () => (await h2.val()) === '', 4000), JSON.stringify(await h2.val()));
    // Both at once: each command whole, whoever sends first.
    await settledShell(page, h);
    await h.type('echo aaa-$((1+1))'); await sleep(300);
    await h2.type('echo bbb-$((1+1))'); await sleep(500);
    await sendIt(page2);
    await has(/\nbbb-2/);
    await sleep(900);
    await sendIt(page);
    await check(page, `${P} each one's own command runs whole`, await has(/\nbbb-2/) && await has(/\naaa-2/), await x.cap());
  } finally { await page2.close(); await page.bringToFront(); }

  await settledShell(page, h);
  await h.type("PS1='inner$ ' bash --norc"); await sendIt(page);
  await waitFor(async () => /inner\$ $/m.test(await x.cap() + ' '), 4000);
  await check(page, `${P} a shell in the shell is a shell`, await waitFor(async () => (await h.target()) === 'shell' && /inner/.test(await page.evaluate(() => lineBefore())), 5000), await h.label());
  await sleep(500);
  for (const n of [1, 2]) { await h.type(`echo in-$((${n}*5))`); await sleep(200); await sendIt(page); await check(page, `${P} ... command ${n}`, await has(new RegExp(`\\nin-${n * 5}`)), await x.cap()); }
  await sleep(700);
  await h.type('ech'); await h.key('tab');
  await check(page, `${P} ... with Tab`, await waitFor(async () => /^echo/.test(await h.val()), 4000), await h.val());
  await clearComposer(page); await sleep(300);
  // Queued in there it runs in there, and never outside: that may be another
  // machine (ssh), or another user.
  if (await page.evaluate(() => !!paneFg())) {
    const queue = async (t) => { await waitFor(async () => (await h.target()) === 'program', 4000); await setText(page, t); await page.click('#chat-queue-btn'); };
    await h.type('sleep 2'); await sendIt(page);
    await queue('echo inside-$((2+7))');
    await check(page, `${P} ... queued in it, runs in it`, await has(/inner\$ echo inside[^\n]*\ninside-9/, 7000), await x.cap());
    await settledShell(page, h);
    await h.type('sleep 2; exit'); await sendIt(page);
    await queue('echo leaked-$((9+9))');
    await waitFor(() => page.evaluate(() => paneFg() === 'shell'), 6000);
    await sleep(3500);
    await check(page, `${P} ... and not in the one outside`, !/leaked-18/.test(await x.cap()) && /leaked/.test((await h.pending()).join()), await x.cap());
    await page.click('#chat-pending [data-q="cancel"]');
  } else { await h.type('exit'); await sendIt(page); await sleep(1200); }
  await h.type('echo out-$((3*5))'); await sleep(200); await sendIt(page);
  await check(page, `${P} ... and out again`, await has(/\nout-15/), await x.cap());
};

// The page itself writes on the app's line: an uploaded file's path.
scenarios.attach = async (page, h, w) => {
  if (WIN) return;
  const P = 'attach:';
  const x = await freshWindow(page, h, w);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const attach = () => page.setInputFiles('#upload-input', { name: 'shot.png', mimeType: 'image/png', buffer: png });
  await settledShell(page, h);
  // The button is in the composer, on screen without swiping the key strip,
  // and it opens the file picker.
  const where = await page.evaluate(() => {
    const b = document.getElementById('chat-attach').getBoundingClientRect();
    const c = document.getElementById('chat-composer').getBoundingClientRect();
    return { shown: b.width >= 40 && b.height >= 40 && b.left >= 0 && b.right <= innerWidth && b.top >= c.top && b.bottom <= innerHeight,
      inStrip: !!document.querySelector('#chat-keys [data-ck="upload"]') };
  });
  await check(page, `${P} the attach button is in the composer, in view`, where.shown && !where.inStrip, JSON.stringify(where));
  const chooser = page.waitForEvent('filechooser', { timeout: 4000 }).catch(() => null);
  await page.tap('#chat-attach');
  await check(page, `${P} ... and opens the file picker`, await chooser);
  // Raw terminal view: in the header's More menu (the key bar's own is the
  // last key of its strip).
  await page.click('#chat-toggle'); await sleep(500);
  const chooser2 = page.waitForEvent('filechooser', { timeout: 4000 }).catch(() => null);
  await page.click('#scroll-menu-btn'); await sleep(300);
  await page.click('#scroll-menu button:has-text("Attach image")');
  await check(page, `${P} ... and from the More menu of the terminal view`, await chooser2);
  await page.click('#chat-toggle'); await sleep(500);
  await page.focus('#chat-input');
  await attach();
  await check(page, `${P} the path shows in the composer`, await waitFor(async () => /\.png/.test(await h.val()), 5000), JSON.stringify(await h.val()));
  await setText(page, `echo got ${(await h.val()).trim()}`); await sleep(400); await sendIt(page);
  // (tmux joins the output to a command that ends exactly at the edge.)
  await check(page, `${P} ... and in the command`, await waitFor(async () => /(?:\n|\.png)got \S+\.png/.test((await x.cap()).replace(/((?:\n|\.png)got )([\s\S]*)/, (_, a, b) => a + b.replace(/\n/g, ''))), 4000), await x.cap());
  // Right behind a command: the last row of the path is not the new prompt.
  await settledShell(page, h);
  await setText(page, 'echo h""i'); await sendIt(page);
  await waitFor(async () => /^hi$/m.test(await x.cap()), 4000, 20);
  await attach();
  await check(page, `${P} ... also right after a command`, await waitFor(async () => /^\/.*\.png\s*$/.test(await h.val()), 6000), JSON.stringify([await h.val(), await page.evaluate(() => chat.prompt)]));
  await clearComposer(page);
  await settledShell(page, h);
  await h.type(NODE('fake-inline-agent.js')); await sendIt(page);
  await waitFor(async () => (await h.target()) === 'agent', 8000);
  await h.type('look at '); await sleep(500);
  await attach();
  await waitFor(async () => /\.png/.test((await h.val()) + (await x.cap()).split('look at').pop()), 5000);
  await sleep(700);
  await sendIt(page);
  await check(page, `${P} a message keeps the picture added to it`, await waitFor(async () => /MSG<look at [^>]*\.png\s*>/.test((await x.cap()).replace(/\n/g, '')), 5000), await x.cap());
  await setText(page, '/exit'); await sleep(300); await sendIt(page);
};

// Reconnecting over a link so slow that the window's state comes long after
// the connection: what was typed offline still waits for it.
scenarios.slow_feed = async (page, h, w, ctx) => {
  if (WIN) return;
  const P = 'slow feed:';
  const a = await freshWindow(page, h, w);
  if (!(await page.evaluate(() => !!(nativeTerm.pane && nativeTerm.pane.fg)))) return;
  await settledShell(page, h);
  ctx.proxy.dropAll();
  await sleep(150);
  await page.evaluate(() => { clearTimeout(nativeTerm.retryTimer); nativeTerm.retryTimer = -1; });
  await h.type('echo meant-for-the-shell'); await sleep(200); await sendIt(page);
  await paste(a.i, 'cat');
  await sleep(800);
  await page.evaluate(() => {
    const add = EventTarget.prototype.addEventListener;
    window.__add = add;
    WebSocket.prototype.addEventListener = function (t, f, o) {
      return add.call(this, t, t !== 'message' ? f : (e) => (typeof e.data === 'string' ? f(e) : setTimeout(() => f(e), 2500)), o);
    };
    nativeTerm.retryTimer = 0; ntReconnect();
  });
  await check(page, `${P} offline input waits until it is known what is in front`,
    await waitFor(async () => (await h.val()) === 'echo meant-for-the-shell', 7000) && !/meant-for/.test(await a.cap()), `${JSON.stringify(await h.val())} ${await a.cap()}`);
  await page.evaluate(() => { WebSocket.prototype.addEventListener = window.__add; });
  await clearComposer(page);
  await h.key('ctrl-c');
};

// What is lost, or lands elsewhere, when things change at a bad moment.
scenarios.bad_moment = async (page, h, w, ctx) => {
  if (WIN) return;
  const P = 'bad moment:';
  const x = await freshWindow(page, h, w);
  const FEED = await page.evaluate(() => !!(nativeTerm.pane && nativeTerm.pane.fg));
  const offline = async () => { ctx.proxy.dropAll(); await sleep(150); await page.evaluate(() => { clearTimeout(nativeTerm.retryTimer); nativeTerm.retryTimer = -1; }); };
  const online = () => page.evaluate(() => { nativeTerm.retryTimer = 0; ntReconnect(); });
  const has = (re, ms = 4000) => waitFor(async () => re.test(await x.cap()), ms);

  // An answer begun just after the program started, which then ended.
  await settledShell(page, h);
  await setText(page, 'timeout --foreground 5 cat'); await sendIt(page);
  await sleep(700);
  await setText(page, 'echo ran-$((8+8))');
  await sleep(3000);
  await waitFor(async () => (await h.target()) === 'shell', 6000);
  await sleep(900);
  await sendIt(page); await sleep(900);
  await check(page, `${P} an answer to a program that has ended is not run`, !/ran-16/.test(await x.cap()), await x.cap());
  await check(page, `${P} ... it asks`, await page.evaluate(() => !document.getElementById('chat-confirm').hidden));
  await clearComposer(page);

  // A command that goes on over several lines.
  await settledShell(page, h);
  await setText(page, 'cat <<X'); await sendIt(page);
  await sleep(5500);
  await setText(page, 'inside'); await sendIt(page); await sleep(300);
  await setText(page, 'X'); await sendIt(page);
  await check(page, `${P} a here-document gets its lines`, await has(/\ninside\n/), await x.cap());
  await check(page, `${P} ... and the shell is the shell right after`, await waitFor(async () => (await h.target()) === 'shell', 2500), await page.evaluate(() => JSON.stringify([chat.target, chat.prompt, lineBefore()])));

  if (FEED) {
    // Offline, for a program that is gone when the connection is back.
    // It goes down before the server has said that a program runs: the screen
    // shows it, the last word is still "shell".
    await settledShell(page, h);
    await page.evaluate(() => { window.__shellPane = nativeTerm.pane; });
    await setText(page, 'timeout --foreground 4 cat'); await sendIt(page);
    await waitFor(async () => (await h.target()) === 'program', 4000);
    await offline();
    await page.evaluate(() => { nativeTerm.pane = window.__shellPane; });
    await setText(page, 'the-answer'); await sendIt(page);
    await check(page, `${P} what waits for the connection is shown`, /the-answer/.test((await h.pending()).join()), JSON.stringify(await h.pending()));
    await sleep(4500);
    await online();
    await check(page, `${P} ... and given back when its program is gone`, await waitFor(async () => (await h.val()) === 'the-answer', 6000) && !/the-answer/.test(await x.cap()), `${JSON.stringify(await h.val())} ${await x.cap()}`);
    await clearComposer(page);
  }

  // More than the queue holds.
  await settledShell(page, h);
  await offline();
  await setText(page, 'echo ' + 'y'.repeat(70000)); await sendIt(page);
  await check(page, `${P} too much to keep while offline: the text stays`, (await h.val()).length === 70005, String((await h.val()).length));
  await online();
  await clearComposer(page);
  await waitFor(() => page.evaluate(() => ntOnline() && !nativeTerm.queue.length), 6000);
  await settledShell(page, h);

  // A paste goes over HTTP, keys over the socket: here the keys are late.
  await h.type('echo old-line'); await sleep(500);
  await page.evaluate(() => { const o = WebSocket.prototype.send; WebSocket.prototype.send = function (d) { setTimeout(() => o.call(this, d), 600); }; window.__send = o; });
  await setText(page, 'echo new-a\necho new-b'); await sendIt(page);
  await check(page, `${P} a paste waits until the line is empty`, await has(/\nnew-a[\s\S]*\nnew-b/) && !/old-lineecho/.test(await x.cap()), await x.cap());
  await page.evaluate(() => { WebSocket.prototype.send = window.__send; });

  // The answer to a paste comes when its commands are long done and the next
  // one is being typed: that is still a line for the shell.
  await settledShell(page, h);
  await page.route('**/api/paste/**', async (r) => { const a = await r.fetch(); await sleep(1500); await r.fulfill({ response: a }); });
  await setText(page, 'echo late-a\necho late-b'); await sendIt(page);
  await has(/\nlate-b\n/); await sleep(600);
  await h.type('echo typed-meanwhile');
  await sleep(1800);
  await check(page, `${P} a late answer does not turn the next command into input`, (await h.target()) === 'shell' && !(await page.evaluate(() => !!chat.shellBusy)), await h.label());
  await sendIt(page);
  await check(page, `${P} ... it runs`, await has(/\ntyped-meanwhile\n/), await x.cap());
  await page.unroute('**/api/paste/**');

  // A message for an agent, back in its window: the shell is there, with
  // something typed at the desk. The message is not swapped for that.
  await settledShell(page, h);
  await h.type(NODE('fake-inline-agent.js')); await sendIt(page);
  await waitFor(async () => (await h.target()) === 'agent', 8000);
  await h.type('please do the thing'); await sleep(500);
  await h.openWindow('e2e-links');
  await api(`/api/key/${S}/${x.i}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: 'C-z' }) });
  await sleep(700);
  await api(`/api/paste/${S}/${x.i}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'echo desk' }) });
  await h.openWindow(x.name);
  await sleep(2500);
  await check(page, `${P} a message survives its agent's end and a line typed at the desk`, (await h.val()) === 'please do the thing', JSON.stringify(await h.val()));
  await clearComposer(page);
  await h.key('ctrl-c'); await sleep(300);
  // Back in front, it is the agent again.
  await setText(page, 'fg'); await sendIt(page);
  await check(page, `${P} the agent brought back is the target`, await waitFor(async () => (await h.target()) === 'agent', 5000), await h.label());
  await setText(page, ''); await setText(page, '/exit'); await sleep(300); await sendIt(page);

  // Leaving while a password is asked for. (Only the server can tell that.)
  if (!FEED) return;
  await settledShell(page, h);
  await setText(page, 'read -s x'); await sendIt(page);
  await waitFor(async () => (await h.target()) === 'password', 5000);
  await h.openWindow('e2e-links');
  await check(page, `${P} the next window has its own field`, await page.evaluate(() => document.getElementById('chat-secret').hidden && !document.getElementById('chat-input').hidden));
  await h.openWindow(x.name);
  await check(page, `${P} ... and this one its masked one again`, await waitFor(async () => (await h.target()) === 'password', 5000), await h.label());
  await page.focus('#chat-secret').catch(() => {});
  await page.keyboard.press('Enter');
};

// ---- a program that waits for a sign-in in a browser (#197, #198) ----------------
// e2e/fake-signin.js stands in for the CLI; the page it names does not exist and
// is answered here, so that nothing leaves the machine.
// E2E_SHOTS=dir: pictures of the card.
const shot = async (page, name) => {
  if (!process.env.E2E_SHOTS) return;
  const size = page.viewportSize(), phone = size.width < 500 && size.height > 600; // (else the keyboard is up)
  if (phone) { await page.setViewportSize({ width: 390, height: 844 }); await sleep(1500); }
  for (const mode of ['dark', 'light']) {
    await page.evaluate((m) => { setThemeMode(m); document.getElementById('toast-container').textContent = ''; }, mode);
    await sleep(400);
    await page.screenshot({ path: path.join(process.env.E2E_SHOTS, `${name}-${mode}.png`) });
  }
  if (phone) { await page.setViewportSize(size); await sleep(600); }
};
const card = (page) => page.evaluate(() => {
  const el = document.getElementById('signin-card'), q = (n) => el.querySelector(`[data-si="${n}"]`), shown = (n) => (q(n).offsetParent ? q(n).textContent.trim() : null);
  if (!el.offsetParent) return null;
  const r = el.getBoundingClientRect(), box = (e) => (e && e.offsetParent ? e.getBoundingClientRect() : null), input = box(document.getElementById('chat-composer'));
  return {
    host: shown('host'), href: q('open').href, open: shown('open'), code: shown('code'), warn: shown('warn'), note: shown('note'), say: shown('say'), command: shown('command'),
    field: q('field').offsetParent ? q('field').value : null, ph: q('field').placeholder, yes: shown('yes'), over: el.classList.contains('signin-over'),
    small: [...el.querySelectorAll('a, button, input')].filter((b) => b.offsetParent).map((b) => [b.dataset.si, Math.round(b.getBoundingClientRect().height)]).filter((b) => b[1] < 44),
    clear: !input || r.bottom <= input.top + 1, top: Math.round(r.top), bottom: Math.round(r.bottom), wide: el.scrollWidth <= el.clientWidth + 1,
  };
});
const cardIs = (page, fn, ms = 6000) => waitFor(async () => { const c = await card(page); return fn(c) && (c || true); }, ms, 60);
// The page itself is opened from this machine here, which a phone's is not.
const asPhone = async (page) => { await page.evaluate(() => { Object.assign(signinCard.deps.at, { local: false, phone: true }); signinCard.sig = ''; signinLook(); }); return card(page); };
const signinRun = (more, log) => `node ${path.join(ROOT, 'e2e', 'fake-signin.js')} ${more}${log ? ` --log=${log}` : ''}`;
const logOf = (f) => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch (_) { return []; } };
const secretHash = (c) => require('crypto').createHash('sha256').update(c).digest('hex').slice(0, 12);
const backTo = (f, code, state) => { const [a] = logOf(f); return `http://127.0.0.1:${a.port}/oauth/callback?code=${code}&state=${encodeURIComponent(state || a.state)}`; };
const pasteIn = async (page, text) => { await page.fill('#signin-card [data-si="field"]', text); await page.tap('#signin-card [data-si="send"]'); };
const kept = (page, s) => page.evaluate((s) => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]).includes(s) || document.documentElement.outerHTML.includes(s), s);
async function signinPages(ctx) {
  const opened = [];
  await ctx.route(/^https:\/\/(?!127)/, (r) => { opened.push(r.request().url()); return r.fulfill({ contentType: 'text/html', body: '<title>page</title><p id="o"></p><script>document.getElementById("o").textContent = String(window.opener)</script>' }); });
  return opened;
}

scenarios.signin = async (page, h, w) => {
  if (WIN || AGENTS.length) return;
  const P = 'signin:', ctx = page.context(), chromium = (args.browser || 'chromium') === 'chromium';
  const opened = await signinPages(ctx);
  if (chromium) await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE }).catch(() => {});
  const x = await freshWindow(page, h, w);
  const log = (n) => path.join(OUT, `signin-${n}.jsonl`);
  for (let n = 1; n < 9; n++) fs.rmSync(log(n), { force: true });
  const run = async (more, f) => { await setText(page, signinRun(more, f)); await sendIt(page); };
  const SECRET = 'e2eSECRETcode4711';
  let c;

  // Style C: comes back to the computer.
  await page.focus('#chat-input');
  await run('--tool=aws --state=e2e-one', log(1));
  c = await cardIs(page, (v) => v);
  await check(page, `${P} aws login gets a card, the host first`, c && c.host === 'us-east-1.signin.aws.amazon.com' && !c.over, JSON.stringify(c));
  if (!c) return;
  c = await asPhone(page);
  const [first] = logOf(log(1));
  await check(page, `${P} its link is the whole address`, new URL(c.href).searchParams.get('state') === 'e2e-one' && new URL(c.href).searchParams.get('redirect_uri') === `http://127.0.0.1:${first.port}/oauth/callback` && new URL(c.href).searchParams.get('code_challenge').length === 43, c.href);
  await check(page, `${P} it says what will happen, and offers the other command`, /tries to reach the computer, which your phone can't/.test(c.note) && c.command === 'Use aws login --remote instead' && c.ph === `http://127.0.0.1:${first.port}/…`, JSON.stringify(c));
  await check(page, `${P} it took no focus and lies over no input`, (await h.focused()) === 'chat-input' && c.clear && c.wide, JSON.stringify([await h.focused(), c]));
  await check(page, `${P} every target is big enough for a thumb`, !c.small.length, JSON.stringify(c.small));
  await check(page, `${P} a screen reader gets its name`, await page.evaluate(() => document.getElementById('signin-card').getAttribute('aria-label')) === 'Sign in at us-east-1.signin.aws.amazon.com');
  await sleep(800);
  await check(page, `${P} nothing opened by itself`, !opened.length && ctx.pages().length === 1, JSON.stringify(opened));
  await shot(page, 'phone-loopback');

  // Opened, and back.
  const [tab] = await Promise.all([ctx.waitForEvent('page', { timeout: 6000 }).catch(() => null), page.tap('#signin-card [data-si="open"]')]);
  if (tab) await tab.waitForLoadState().catch(() => {});
  await check(page, `${P} the page opens in a tab of its own that can't reach this one`, tab && tab.url() === c.href && (await tab.textContent('#o')) === 'null', tab && tab.url());
  if (tab) await tab.close();
  await check(page, `${P} ... and the card is there on return`, !!(await card(page)));

  // What was pasted: checked by the server, gone from here whatever it says.
  await pasteIn(page, 'm%2Fo');
  c = await cardIs(page, (v) => v && /Paste the whole address/.test(v.say || ''));
  await check(page, `${P} a piece of an address: it says what is wanted`, c && c.say.includes(`http://127.0.0.1:${first.port}`) && c.field === '', JSON.stringify(await card(page)));
  await pasteIn(page, backTo(log(1), SECRET, 'another'));
  c = await cardIs(page, (v) => v && /earlier attempt/.test(v.say || ''));
  await check(page, `${P} another state is refused, and nothing reached the program`, c && c.field === '' && logOf(log(1)).length === 1, JSON.stringify([await card(page), logOf(log(1))]));

  // Half typed, then another window: it does not come along, nor does it stay.
  await page.fill('#signin-card [data-si="field"]', backTo(log(1), SECRET));
  await page.evaluate(() => { document.activeElement.blur(); recSave(); });
  await check(page, `${P} what is in its field is in no draft`, !(await page.evaluate((s) => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, [...chat.recs]]).includes(s), SECRET)));
  await h.openWindow('e2e-shell');
  await check(page, `${P} another terminal has no card`, !(await card(page)) && !(await kept(page, SECRET)) && (await page.inputValue('#signin-card [data-si="field"]')) === '');
  await h.openWindow(x.name);
  c = await cardIs(page, (v) => v);
  await check(page, `${P} back in its own it is there, the field empty`, c && c.field === '', JSON.stringify(c));

  // An iPhone throws the page away while the other tab is open.
  await page.reload();
  c = await cardIs(page, (v) => v && v.field !== null, 15000);
  await check(page, `${P} after a reload it is back, from the screen alone`, c && new URL(c.href).searchParams.get('state') === 'e2e-one', JSON.stringify(c));
  if (!c) return;
  await asPhone(page);

  // The other command: in the input line, for the person to run.
  await page.tap('#signin-card [data-si="command"]');
  await sleep(500);
  await check(page, `${P} the other command is put in the input line`, (await h.val()) === 'aws login --remote', await h.val());
  await check(page, `${P} ... and typed into nothing`, !/--remote/.test((await x.cap()).split('Waiting for the browser')[1] || '') && logOf(log(1)).length === 1, await x.cap());
  await shot(page, 'phone-command');
  await sleep(700);
  await check(page, `${P} ... where Send asks first`, await page.evaluate(() => !document.getElementById('chat-confirm').hidden));
  await clearComposer(page);

  // The keyboard is up: its field and the message box are both in view.
  const full = page.viewportSize();
  await page.focus('#signin-card [data-si="field"]');
  await page.setViewportSize({ width: full.width, height: 420 });
  await sleep(1800);
  c = await card(page);
  await check(page, `${P} with the keyboard up it stays, over no input`, c && c.field === '' && c.clear, JSON.stringify(c));
  await check(page, `${P} ... and its field can be seen`, await page.evaluate(() => { const f = document.querySelector('#signin-card [data-si="field"]'), a = f.getBoundingClientRect(), b = document.getElementById('signin-card').getBoundingClientRect(); return document.activeElement === f && a.top >= b.top && a.bottom <= b.bottom; }));
  await shot(page, 'phone-keyboard');
  await page.setViewportSize(full);
  await page.evaluate(() => document.activeElement.blur());
  await sleep(600);

  await pasteIn(page, ` ${backTo(log(1), SECRET)} `);
  const done = await waitFor(() => logOf(log(1)).length > 1, 8000);
  const hit = logOf(log(1))[1];
  await check(page, `${P} the address is passed on, once`, done && hit.state === 'ok' && hit.code === secretHash(SECRET) && logOf(log(1)).length === 2, JSON.stringify(logOf(log(1))));
  await check(page, `${P} it says "passed on", not "signed in"`, await waitFor(() => page.evaluate(() => /^Passed on\./.test([...document.querySelectorAll('.toast, #signin-card [data-si="say"]')].map((e) => e.textContent).find((t) => /Passed/.test(t)) || '')), 4000));
  await check(page, `${P} the card goes with the sign-in`, await waitFor(async () => !(await card(page)), 5000), JSON.stringify(await card(page)));
  await check(page, `${P} the code is nowhere: page, storage, terminal, server log`, !(await kept(page, SECRET)) && !(await x.cap()).includes(SECRET) && !fs.readFileSync(path.join(OUT, 'server.log'), 'utf8').includes(SECRET));

  // Where the server can't tell whose port it is.
  await settledShell(page, h);
  await run('--tool=wrangler --port=0', log(2));
  await cardIs(page, (v) => v);
  const { port } = logOf(log(2))[0], bodies = [];
  let again = 0; // so many a yes is answered with another question
  await page.route('**/api/signin/callback/**', (r) => {
    const b = r.request().postDataJSON();
    bodies.push(b);
    return b.confirmPort && !(again && again--) ? r.fulfill({ json: { ok: true, status: 200 } }) : r.fulfill({ status: 409, json: { code: 'CONFIRM', port, error: `Uptelier can't tell here which program listens on port ${port}. Pass it on if you started this sign-in in this terminal.` } });
  });
  await pasteIn(page, backTo(log(2), SECRET));
  c = await cardIs(page, (v) => v && v.yes);
  await check(page, `${P} it names the port and asks`, c && c.yes === `Pass on to port ${port}` && c.say.includes(String(port)) && c.field === null && !c.small.length, JSON.stringify(await card(page)));
  await shot(page, 'phone-confirm');
  await page.tap('#signin-card [data-si="yes"]');
  await waitFor(() => bodies.length > 1, 4000);
  const uid = await page.evaluate(() => chat.windowUid);
  await check(page, `${P} ... then sends the port with it, and the window it was found in`, bodies.length === 2 && bodies[1].confirmPort === port && bodies.every((b) => b.uid === uid && uid), JSON.stringify(bodies.map((b) => ({ ...b, url: 0 }))));
  // Another program has the port by then: it asks again, with what was pasted.
  bodies.length = 0;
  again = 1;
  await pasteIn(page, backTo(log(2), SECRET));
  await cardIs(page, (v) => v && v.yes);
  await page.tap('#signin-card [data-si="yes"]');
  await waitFor(() => bodies.length > 1, 4000);
  c = await cardIs(page, (v) => v && v.yes && v.say.includes(String(port)));
  await check(page, `${P} ... a yes answered with another question: asked again`, c && c.yes === `Pass on to port ${port}` && c.field === null && bodies.length === 2, JSON.stringify([await card(page), bodies.length]));
  again = 0;
  await page.tap('#signin-card [data-si="yes"]');
  await waitFor(() => bodies.length > 2, 4000);
  await check(page, `${P} ... and nothing has to be pasted again`, bodies.length === 3 && bodies[2].confirmPort === port && bodies[2].url === bodies[0].url && !!(await cardIs(page, (v) => v && /^Passed on/.test(v.say || ''), 3000)) && !(await kept(page, SECRET)), JSON.stringify([bodies.length, await card(page)]));
  await page.unroute('**/api/signin/callback/**');

  // Dismissed: it stays away. The next one is news.
  await page.tap('#signin-card [data-si="close"]');
  await sleep(300);
  await page.evaluate(() => signinLook());
  await check(page, `${P} dismissed, it stays away`, !(await card(page)));
  // Its link tapped after all: then what comes after is wanted again.
  const [tab2] = await Promise.all([ctx.waitForEvent('page', { timeout: 6000 }).catch(() => null), page.locator('#chat-live .web-link').last().tap()]);
  await check(page, `${P} its link opened from the terminal brings it back`, tab2 && !!(await cardIs(page, (v) => v, 3000)));
  if (tab2) await tab2.close();
  await h.key('ctrl-c');
  await check(page, `${P} stopped with Ctrl-C it goes`, await waitFor(async () => !(await card(page)), 5000));

  // A page that is in no table: the server itself asks, and names who gets it.
  await settledShell(page, h);
  await run('--state=e2e-ask', log(6));
  c = await cardIs(page, (v) => v);
  const asked = (logOf(log(6))[0] || {}).port;
  for (const [yes, what] of [[false, 'a no sends nothing'], [true, 'a yes passes it on, once']]) {
    await pasteIn(page, backTo(log(6), SECRET));
    c = await cardIs(page, (v) => v && v.yes);
    await check(page, `${P} an unknown page: the program, the port and the path are named`, c && c.yes === `Pass on to port ${asked}` && /\bnode\b/.test(c.say) && c.say.includes(String(asked)) && c.say.includes('/oauth/callback') && c.wide && c.clear && !c.small.length && logOf(log(6)).length === 1, JSON.stringify([await card(page), logOf(log(6))]));
    if (yes) await shot(page, 'phone-confirm-real');
    await page.tap(`#signin-card [data-si="${yes ? 'yes' : 'no'}"]`);
    if (yes) await waitFor(() => logOf(log(6)).length > 1, 8000); else await sleep(600);
    const got = logOf(log(6)).slice(1);
    await check(page, `${P} ... ${what}`, yes ? got.length === 1 && got[0].code === secretHash(SECRET) && got[0].state === 'ok' : !got.length && /Nothing was sent/.test((await card(page) || {}).say || ''), JSON.stringify([got, await card(page)]));
  }
  await check(page, `${P} ... and the code is not kept`, await waitFor(async () => !(await card(page)), 5000) && !(await kept(page, SECRET)));

  // Style A: a code from the page goes into the terminal.
  await settledShell(page, h);
  await run('code', log(3));
  c = await cardIs(page, (v) => v);
  await check(page, `${P} a program that wants the page's code: a field for it`, c && c.field === '' && c.ph === 'Paste the code' && !c.command && !c.small.length, JSON.stringify(c));
  await shot(page, 'phone-code');
  await pasteIn(page, `${SECRET}\n`);
  await check(page, `${P} ... it gets there`, await waitFor(() => logOf(log(3)).some((l) => l.code === secretHash(SECRET)), 6000), await x.cap());
  // (The terminal echoes what a program reads; nothing else has it.)
  await check(page, `${P} ... and is not kept`, !(await page.evaluate((s) => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, [...chat.recs], document.getElementById('signin-card').outerHTML]).includes(s), SECRET)));
  await waitFor(async () => !(await card(page)), 5000);

  // Left on the screen by a file, under a prompt nobody can recognise: not the
  // next program's.
  await settledShell(page, h);
  const left = path.join(OUT, 'left.txt');
  fs.writeFileSync(left, '! First copy your one-time code: EVIL-C0DE\nPress Enter to open github.com in your browser...\n');
  await setText(page, `OLD=$PS1; PS1='λ '; clear; cat ${left}`); await sendIt(page);
  await sleep(2600);
  await check(page, `${P} no card while the shell is in front`, !(await card(page)) && /EVIL-C0DE/.test((await x.cap()).replace(/\s/g, '')), JSON.stringify([await card(page), await x.cap()]));
  await setText(page, 'sleep 4'); await sendIt(page);
  let early = null;
  for (let i = 0; i < 25; i++) { early = early || await card(page); await sleep(100); }
  await check(page, `${P} ... nor for a program started after it`, !early && await page.evaluate(() => paneFg() === 'program'), JSON.stringify([early, await page.evaluate(() => nativeTerm.pane)]));
  await waitFor(() => page.evaluate(() => paneFg() === 'shell'), 6000);
  await setText(page, 'PS1=$OLD; clear'); await sendIt(page);
  await sleep(600);

  // Style B: a code from the terminal goes onto the page.
  await settledShell(page, h);
  await run('device', log(4));
  c = await cardIs(page, (v) => v);
  await check(page, `${P} a device code: large, with its page and a warning`, c && c.code === 'FAKE-1234' && c.host === 'github.com' && c.href === 'https://github.com/login/device' && /^Only if you started this sign-in yourself\./.test(c.warn) && c.field === null && !c.small.length, JSON.stringify(c));
  await shot(page, 'phone-device');
  const [tab3] = await Promise.all([ctx.waitForEvent('page', { timeout: 6000 }).catch(() => null), page.tap('#signin-card [data-si="open"]')]);
  await check(page, `${P} one tap opens the page`, tab3 && /github\.com\/login\/device$/.test(tab3.url()), tab3 && tab3.url());
  if (tab3) await tab3.close();
  if (chromium) { await page.bringToFront(); await check(page, `${P} ... with the code copied`, (await page.evaluate(() => navigator.clipboard.readText().catch((e) => e.message))) === 'FAKE-1234', await page.evaluate(() => navigator.clipboard.readText().catch((e) => e.message))); }
  await setText(page, ''); await sendIt(page); // Enter, as the card says
  await check(page, `${P} it goes when the program has it`, await waitFor(async () => !(await card(page)), 6000));

  // What is no sign-in, or an old one.
  const u = 'https://signin.fakecli.test/authorize?response_type=code&client_id=cli-1&state=abc123&redirect_uri=http%3A%2F%2F127.0.0.1%3A3000%2Fcb';
  const put = (n, t) => { const f = path.join(OUT, n); fs.writeFileSync(f, t); return f; };
  await settledShell(page, h);
  const seen = async () => { let on = false; for (let i = 0; i < 20; i++) { on = on || !!(await card(page)); await sleep(100); } return on; };
  await setText(page, `cat ${put('oauth.md', `# OAuth\n\nSend the user to\n\n    ${u}\n\nand wait.\n`)}`); await sendIt(page);
  await check(page, `${P} no card for a README with one`, !(await seen()), JSON.stringify(await card(page)));
  await setText(page, `timeout 4 tail -f ${put('app.log', `2026-01-02 10:11:12 INFO opening ${u}\n2026-01-02 10:11:13 INFO waiting\n`)}`); await sendIt(page);
  await check(page, `${P} ... nor for a log`, !(await seen()), JSON.stringify(await card(page)));
  await settledShell(page, h);
  await setText(page, `less ${path.join(OUT, 'oauth.md')}`); await sendIt(page);
  await check(page, `${P} ... nor for one open in a pager`, !(await seen()), JSON.stringify(await card(page)));
  await page.evaluate(() => ntSend('q'));

  // Hostile: a host that only looks like one, markup, a command of its own.
  await settledShell(page, h);
  const evil = `https://signin.\u0430ws.amazon.com.${'very-long-'.repeat(5)}name.evil.test/v1/authorize?response_type=code&client_id=x1&state=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E&redirect_uri=http%3A%2F%2F127.0.0.1%3A5999%2F%3Cb%3E`;
  const js = put('evil.js', `console.log('$ aws login; rm -rf x');console.log(${JSON.stringify(evil)});console.log('Waiting <img src=x onerror=alert(1)>');setInterval(()=>{},1e6)`);
  await setText(page, `node ${js}`); await sendIt(page);
  c = await cardIs(page, (v) => v);
  await check(page, `${P} a look-alike host is shown as what it is, whole`, c && /^signin\.xn--/.test(c.host) && /\.evil\.test$/.test(c.host) && c.wide && c.clear && !/rm -rf/.test(c.command || ''), JSON.stringify(c));
  await check(page, `${P} ... and nothing in it is markup`, await page.evaluate(() => !document.querySelector('#signin-card img, #signin-card b')));
  await shot(page, 'phone-hostile');
  await h.key('ctrl-c');
  await waitFor(async () => !(await card(page)), 5000);

  // In the messages view: an agent that ran the command itself.
  await settledShell(page, h);
  const ag = put('signin-agent.js', `const o=process.stdout,{spawn}=require('child_process');let out='',inp='';
const draw=()=>{const c=o.columns,r='─'.repeat(c),body=['❯ ! aws login','  ⎿ '];for(const l of out.split('\\n'))for(let i=0;i===0||i<l.length;i+=c-5)body.push('     '+l.slice(i,i+c-5));
const L=[...body,'',r,'❯ '+inp,r,'  ⏵⏵ auto mode on (shift+tab to cycle)'];while(L.length<o.rows)L.unshift('');const s=L.slice(-o.rows);o.write('\\x1b[H'+s.map((l,i)=>'\\x1b['+(i+1)+';1H\\x1b[2K'+l).join('')+'\\x1b['+(o.rows-2)+';'+(3+inp.length)+'H')};
o.write('\\x1b[?1049h');process.stdin.setRawMode(true);
const k=spawn(process.execPath,[${JSON.stringify(path.join(ROOT, 'e2e', 'fake-signin.js'))},'--tool=aws','--log=${log(5)}'],{stdio:['ignore','pipe','inherit']});
k.stdout.on('data',(d)=>{out+=d;draw()});o.on('resize',draw);draw();
process.stdin.on('data',(d)=>{d=String(d);if(d==='\\x03'){k.kill();o.write('\\x1b[?1049l');process.exit(0)}inp=(inp+d).replace(/[^ -~]/g,'');draw()});`);
  await page.route(/\/api\/chat\//, (r) => r.fulfill({ json: { available: true, agent: 'claude', sid: 'e2e', offset: 100, cwd: ROOT, more: false,
    events: +new URL(r.request().url()).searchParams.get('offset') === 100 ? [] : [{ k: 'user', id: 'a', text: 'Sign in to AWS' }, { k: 'text', id: 'b', text: 'Running it now. Open the page it prints and approve.' }] } }));
  await setText(page, `node ${ag}`); await sendIt(page);
  c = await cardIs(page, (v) => v, 10000);
  await waitFor(() => page.evaluate(() => ccMode()), 6000);
  await check(page, `${P} in the messages view: the sign-in an agent started`, c && c.host === 'us-east-1.signin.aws.amazon.com' && !c.over && c.clear && await page.evaluate(() => ccMode()), JSON.stringify([await card(page), await page.evaluate(() => [ccMode(), chat.target])]));
  await shot(page, 'phone-agent');
  await pasteIn(page, backTo(log(5), 'e2eAGENTcode'));
  await check(page, `${P} ... and it is finished from there`, await waitFor(() => logOf(log(5)).length > 1, 8000) && !(await kept(page, 'e2eAGENTcode')), JSON.stringify([logOf(log(5)), await card(page)]));
  await page.unroute(/\/api\/chat\//);
  await h.key('ctrl-c');
  await waitFor(async () => !(await card(page)), 5000);
  await settledShell(page, h);
  await ctx.unroute(/^https:\/\/(?!127)/);
};

// The same over the raw terminal: on a phone, and with a mouse on a computer.
scenarios.signin_term = async (page, h, w) => {
  if (WIN || AGENTS.length) return;
  const P = 'signin in the terminal:', browser = page.context().browser();
  const x = await freshWindow(page, h, w);
  const log = (n) => path.join(OUT, `signin-term-${n}.jsonl`);
  for (let n = 1; n < 4; n++) fs.rmSync(log(n), { force: true });
  const free = (p) => p.evaluate(() => {
    const t = nativeTerm.term, r = document.querySelector('#terminal-native .xterm-screen').getBoundingClientRect(), row = r.height / t.rows;
    const y = r.top + t.buffer.active.cursorY * row, c = document.getElementById('signin-card').getBoundingClientRect();
    return { free: c.bottom <= y + 1 || c.top >= y + row - 1, card: [Math.round(c.top), Math.round(c.bottom)], cursor: [Math.round(y), Math.round(y + row)] };
  });
  await signinPages(page.context());
  await page.evaluate(() => { if (chatActive()) toggleChatView(); });
  await sleep(300);
  await paste(x.i, signinRun('--tool=aws', log(1)));
  let c = await cardIs(page, (v) => v);
  if (c) c = await asPhone(page);
  await check(page, `${P} on a phone the card lies over it`, c && c.over && c.host === 'us-east-1.signin.aws.amazon.com' && !c.small.length && c.wide, JSON.stringify(c));
  if (!c) return;
  await check(page, `${P} ... not over the line with the cursor`, (await free(page)).free, JSON.stringify(await free(page)));
  await check(page, `${P} ... and the terminal keeps its size`, await page.evaluate(() => { const d = termDims(); return d.rows === nativeTerm.term.rows; }));
  await shot(page, 'phone-term');
  await page.tap('#signin-card [data-si="copy"]');
  await check(page, `${P} a tap on it is not one on the terminal`, await page.evaluate(() => !(document.activeElement && document.activeElement.closest('#terminal-native'))) || (await h.focused()) !== 'signin-card');
  // The other view has it too, with nothing lost.
  await page.fill('#signin-card [data-si="field"]', 'half');
  await page.evaluate(() => toggleChatView());
  await sleep(700);
  c = await card(page);
  await check(page, `${P} it moves along to the other view and back`, c && !c.over && c.field === 'half' && c.clear, JSON.stringify(c));
  await page.evaluate(() => toggleChatView());
  await sleep(400);
  await check(page, `${P} ... back`, (await card(page) || {}).over, JSON.stringify(await card(page)));
  await pasteIn(page, backTo(log(1), 'e2eTERMcode'));
  await check(page, `${P} the address is passed on`, await waitFor(() => logOf(log(1)).length > 1, 8000), JSON.stringify([logOf(log(1)), await card(page)]));
  await check(page, `${P} ... and the card goes`, await waitFor(async () => !(await card(page)), 5000));
  // ⋯ puts its keys over the last lines and moves the picture up: with the card
  // under the cursor's line, and above it.
  const keys = (on) => page.evaluate((v) => { toggleKeybar(true); toggleMoreKeys(v); }, on).then(() => sleep(500));
  const seen = () => page.evaluate(() => { const k = document.getElementById('keybar-panel').getBoundingClientRect(), e = document.getElementById('signin-card'), b = e.getBoundingClientRect(); return { keys: k.height > 0, under: b.bottom > k.top + 1, top: e.classList.contains('signin-top'), shown: !!e.offsetParent && getComputedStyle(e).visibility !== 'hidden' }; });
  for (const [where, before, code] of [['at the bottom', 'clear', 'KEYS-0001'], ['at the top', 'clear; seq 60', 'KEYS-0002']]) {
    await paste(x.i, before);
    await sleep(500);
    await paste(x.i, signinRun(`device --code=${code}`));
    c = await cardIs(page, (v) => v && v.code === code);
    await sleep(500);
    const was = await seen();
    await keys(true);
    const o = await seen(), f = await free(page);
    await check(page, `${P} ⋯ doesn't cover a card ${where}, nor the card the cursor's line`, c && was.top === (where === 'at the top') && o.keys && o.shown && !o.under && f.free, JSON.stringify([was, o, f]));
    await shot(page, `phone-term-keys-${where.slice(7)}`);
    // A tap with a finger: nothing moves away under it.
    await page.evaluate(() => { window.__tapped = []; document.addEventListener('click', (e) => { const b = e.target.closest('#signin-card [data-si]'); window.__tapped.push(b ? b.dataset.si : e.target.id || e.target.className); if (b && b.dataset.si === 'open') e.preventDefault(); }, { capture: true, once: true }); });
    const open = await page.locator('#signin-card [data-si="open"]').boundingBox();
    await page.touchscreen.tap(open.x + open.width / 2, open.y + open.height / 2);
    await sleep(400);
    await check(page, `${P} ... and a tap on "Open page" there is one`, (await page.evaluate(() => window.__tapped.join())) === 'open', JSON.stringify(await page.evaluate(() => window.__tapped)));
    await keys(false);
    await check(page, `${P} ... and it is back where it was`, JSON.stringify(await seen()) === JSON.stringify(was) && (await free(page)).free, JSON.stringify([was, await seen()]));
    await page.locator('#keybar-strip [data-key="ctrl-c"]').tap();
    await waitFor(async () => !(await card(page)), 6000);
  }
  // Its field brings the keyboard, and there is no room for both.
  await paste(x.i, 'clear');
  await sleep(500);
  await paste(x.i, signinRun('code'));
  await cardIs(page, (v) => v && v.field !== null);
  await keys(true);
  await page.locator('#signin-card [data-si="field"]').tap();
  await sleep(400);
  await check(page, `${P} a tap on its field goes there, and closes ⋯`, await page.evaluate(() => document.activeElement === document.querySelector('#signin-card [data-si="field"]') && document.getElementById('keybar-panel').hidden), JSON.stringify([await seen(), await h.focused()]));
  await page.evaluate(() => document.activeElement.blur());
  await page.locator('#keybar-strip [data-key="ctrl-c"]').tap();
  await waitFor(async () => !(await card(page)), 6000);
  await page.evaluate(() => { if (!chatActive()) toggleChatView(); });

  // On a computer, further down the screen.
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  try {
    await signinPages(ctx);
    const d = await ctx.newPage();
    await d.addInitScript(() => { try { localStorage.setItem('hb.chatView', '0'); } catch (_) {} });
    await d.goto(`${BASE}/?s=${S}&i=${x.i}`);
    await waitFor(() => d.evaluate(() => !!(nativeTerm.term && nativeTerm.ws && nativeTerm.ws.readyState === 1 && document.activeElement.closest('#terminal-native'))), 15000, 200);
    await d.locator('#terminal-native').click({ position: { x: 300, y: 300 } });
    await paste(x.i, 'clear');
    await sleep(400);
    await paste(x.i, signinRun('--tool=aws --state=desk', log(2)));
    c = await cardIs(d, (v) => v);
    await check(d, `${P} on a computer it is a small one beside the output`, c && c.over && c.wide, JSON.stringify(c));
    await check(d, `${P} ... away from the cursor`, c && (await free(d)).free, JSON.stringify(c && await free(d)));
    await shot(d, 'desk-loopback');
    const inTerm = () => d.evaluate(() => !!document.activeElement.closest('#terminal-native'));
    await check(d, `${P} ... the keyboard is still the terminal's`, await inTerm());
    await d.click('#signin-card [data-si="copy"]');
    await check(d, `${P} ... also after a click on a button`, await inTerm());
    await paste(x.i, Array.from({ length: 3 }, () => 'x').join(''));
    await d.fill('#signin-card [data-si="field"]', backTo(log(2), 'e2eDESKcode'));
    await d.press('#signin-card [data-si="field"]', 'Enter');
    await check(d, `${P} Enter in its field passes it on`, await waitFor(() => logOf(log(2)).length > 1, 8000), JSON.stringify([logOf(log(2)), await card(d)]));
    await waitFor(async () => !(await card(d)), 5000);
    // A device code with the screen full: the cursor is at the bottom.
    await sleep(600);
    await paste(x.i, 'seq 60');
    await sleep(500);
    await paste(x.i, signinRun('device', log(3)));
    c = await cardIs(d, (v) => v);
    await check(d, `${P} a device code, with the cursor at the bottom`, c && c.code === 'FAKE-1234' && (await free(d)).free, JSON.stringify(c && [c, await free(d)]));
    await shot(d, 'desk-device');
    await d.locator('#terminal-native').click({ position: { x: 100, y: 500 } });
    await d.keyboard.press('Enter');
    await check(d, `${P} typing in the terminal goes on beside it`, await waitFor(async () => !(await card(d)), 6000), JSON.stringify(await card(d)));
  } finally { await ctx.close(); }
  await page.context().unroute(/^https:\/\/(?!127)/);
};

// With little room it is one line, which offers nothing but the rest of it. What
// is typed in, and an agent's question, stay in reach; and the button of a device
// code is never there without its warning.
const roomOf = (page) => page.evaluate(() => {
  const el = document.getElementById('signin-card'), q = (n) => el.querySelector(`[data-si="${n}"]`), on = (n) => !!q(n).offsetParent;
  if (!el.offsetParent) return null;
  const c = el.getBoundingClientRect(), over = el.classList.contains('signin-over'), at = el.scrollTop, part = (e) => { const r = e.getBoundingClientRect(); return Math.max(0, Math.min(r.bottom, c.bottom) - Math.max(r.top, c.top)) / r.height; };
  const alone = []; // where it can be scrolled to and the button is there without the warning
  if (on('open') && on('warn')) for (let y = 0; y <= el.scrollHeight - el.clientHeight; y += 2) { el.scrollTop = y; if (part(q('open')) > 0.98 && part(q('warn')) < 0.98) alone.push(y); }
  el.scrollTop = at;
  let clear;
  if (over) {
    const t = nativeTerm.term, b = t.buffer.active, r = document.querySelector('#terminal-native .xterm-screen').getBoundingClientRect(), row = r.height / t.rows, y = r.top + b.cursorY * row, x = r.left + b.cursorX * r.width / t.cols;
    clear = getComputedStyle(el).visibility === 'hidden' || c.bottom <= y + 1 || c.top >= y + row - 1 || c.left > x;
  } else { const i = document.getElementById('chat-composer').getBoundingClientRect(); clear = c.bottom <= i.top + 1 && i.bottom <= innerHeight + 1; }
  return { short: el.classList.contains('signin-short'), show: on('show') ? q('show').textContent : null, offers: ['open', 'copy', 'field', 'code', 'command'].filter(on), host: q('host').textContent, height: Math.round(c.height), alone, clear, over, scroll: at };
});
scenarios.signin_room = async (page, h, w) => {
  if (WIN || AGENTS.length) return;
  const P = 'signin with little room:', full = page.viewportSize();
  await signinPages(page.context());
  const x = await freshWindow(page, h, w);
  const press = (n) => page.evaluate((n) => document.querySelector(`#signin-card [data-si="${n}"]`).click(), n);
  const at = async (width, height, fn) => { await page.setViewportSize({ width, height }); await sleep(700); let r = null; await waitFor(async () => { r = await roomOf(page); return r && fn(r); }, 4000, 100); return r; };
  for (const kind of ['device --hold', 'code', '--tool=aws']) {
    const K = kind.split(' ')[0].replace('--tool=', '');
    await paste(x.i, `clear; ${signinRun(kind)}`);
    if (!await cardIs(page, (v) => v)) { await check(page, `${P} ${K}: a card`, false, await x.cap()); continue; }
    for (const view of ['messages', 'terminal']) {
      if (view === 'terminal' && K !== 'device') {
        // Printed anew: a narrower terminal cuts off the line the cursor is on
        // (xterm), and then nothing knows the question. (A device code has none,
        // and is the same one again: that has ended, and is not shown.)
        await page.setViewportSize(full); await sleep(500);
        await api(`/api/key/${S}/${x.i}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: 'C-c' }) });
        await settledShell(page, h);
        await paste(x.i, `clear; ${signinRun(kind)}`);
        await cardIs(page, (v) => v);
      } else if (view === 'messages') {
        // The phone is turned, looked at for a while, and turned back.
        for (const [way, size] of [['on its side', { width: full.height, height: full.width }], ['upright again', full]]) {
          await page.setViewportSize(size); await sleep(3500);
          const t = await roomOf(page);
          await check(page, `${P} ${K}: ${way} it is there, clear of the message box`, t && t.clear && !t.alone.length, JSON.stringify(t));
        }
      }
      await page.evaluate((v) => { if (chatActive() !== (v === 'messages')) toggleChatView(); }, view);
      let r = await at(full.width, full.height, (v) => !v.short && v.clear);
      await check(page, `${P} ${K}, ${view}: all of it where there is room`, r && !r.short && !r.show && r.offers.includes('open') && r.clear, JSON.stringify(r));
      for (const [width, height] of [[390, 420], [320, 300], [844, 250]]) {
        const N = `${P} ${K}, ${view} ${width}x${height}:`;
        r = await at(width, height, (v) => v.clear && (height === 420 || v.short));
        await check(page, `${N} by itself off the line that is typed in`, r && r.clear && !r.alone.length && (height === 420 || r.short), JSON.stringify(r));
        if (view === 'messages' && height === 420) await check(page, `${N} some of the messages stay in view`, await page.evaluate(() => document.getElementById('chat-scroll').clientHeight >= 80), JSON.stringify(r));
        if (!r || !r.short) continue;
        await check(page, `${N} one line: where, and a button for the rest`, r.show === 'Show' && !r.offers.length && r.height <= 56 && r.host, JSON.stringify(r));
        await press('show');
        r = await roomOf(page);
        await check(page, `${N} ... that opens it, the warning with its button`, r && !r.short && r.show === 'Less' && r.offers.includes('open') && r.scroll === 0 && !r.alone.length && (r.over || r.clear), JSON.stringify(r));
        await page.evaluate(() => signinLook());
        await check(page, `${N} ... and it stays open`, !(await roomOf(page)).short);
        await press('show');
        await check(page, `${N} ... until it is folded`, (await roomOf(page)).short);
      }
    }
    // Over the terminal, higher than it can be there: it stays where it was
    // scrolled to while the program draws, and its field in sight while in use.
    await page.evaluate(() => { if (chatActive()) toggleChatView(); });
    r = await at(390, 280, (v) => v.short && v.clear);
    if (r && r.short) await press('show');
    const placed = () => page.evaluate(async () => {
      const el = document.getElementById('signin-card'), f = el.querySelector('[data-si="field"]'), out = [];
      for (let i = 0; i < 5; i++) { signinLook(); placeSignin(); const a = f.getBoundingClientRect(), b = el.getBoundingClientRect(); out.push([Math.round(el.scrollTop), document.activeElement === f && a.top >= b.top - 1 && a.bottom <= b.bottom + 1]); await new Promise((r) => setTimeout(r, 60)); }
      return out;
    });
    const by = await page.evaluate(() => { const el = document.getElementById('signin-card'); el.scrollTop = 37; return [el.scrollTop, el.scrollHeight - el.clientHeight]; });
    let p = await placed();
    await check(page, `${P} ${K}: scrolled by hand it stays there`, (by[1] > 10 || K === 'code') && by[0] === Math.min(37, by[1]) && p.every(([y]) => y === by[0]), JSON.stringify([by, p]));
    if (K !== 'device') {
      await page.evaluate(() => { document.getElementById('signin-card').scrollTop = 0; document.querySelector('#signin-card [data-si="field"]').focus(); });
      await sleep(400);
      p = await placed();
      await check(page, `${P} ${K}: the field that is typed in stays in sight`, p.every(([, seen]) => seen), JSON.stringify(p));
      for (const [width, height] of [[390, 280], [320, 300], [390, 664]]) {
        await page.setViewportSize({ width, height });
        await sleep(700);
        const under = await page.evaluate(() => { const el = document.getElementById('signin-card'), c = el.getBoundingClientRect(), out = []; for (const n of ['field', 'send']) { const r = el.querySelector(`[data-si="${n}"]`).getBoundingClientRect(); for (let x = r.left + 3; x < r.right - 2; x += 6) for (let y = Math.max(r.top, c.top) + 3; y < Math.min(r.bottom, c.bottom) - 2; y += 6) { const e = document.elementFromPoint(x, y); if (!el.contains(e)) out.push(n, e && (e.id || e.className)); } } return [...new Set(out)]; });
        await check(page, `${P} ${K}, ${width}x${height}: no button lies over it`, !under.length, JSON.stringify(under));
      }
      await page.evaluate(() => document.activeElement.blur());
    }
    await page.setViewportSize(full);
    await page.evaluate(() => { if (!chatActive()) toggleChatView(); });
    await sleep(300);
    await check(page, `${P} ${K}: the button for the keys is where it was`, await page.evaluate(() => { const b = document.querySelector('.keybar-fab'); return !b.style.transform && !b.style.visibility; }));
    await h.key('ctrl-c');
    await waitFor(async () => !(await card(page)), 5000);
    await settledShell(page, h);
  }

  // Scrolled to its field, and then the program goes on to another one.
  const js = (n, t) => { const f = path.join(OUT, n); fs.writeFileSync(f, t); return f; };
  const two = js('signin-two.js', `console.log('Open:\\n\\nhttps://signin.fakecli.test/authorize?response_type=code&client_id=c1&state=s1&redirect_uri=http%3A%2F%2F127.0.0.1%3A3999%2Fcb\\n\\nWaiting...');
process.stdin.once('data',()=>console.log('\\n! First copy your one-time code: FAKE-5678\\nPress Enter to open github.com in your browser...'));setInterval(()=>{},1e6)`);
  await paste(x.i, `clear; node ${two}`);
  await cardIs(page, (v) => v);
  await page.setViewportSize({ width: 390, height: 580 });
  await sleep(600);
  await page.evaluate(() => { const el = document.getElementById('signin-card'); el.style.maxHeight = '120px'; el.scrollTop = 80; });
  const was = (await roomOf(page)).scroll;
  await setText(page, ''); await sendIt(page);
  const c2 = await cardIs(page, (v) => v && v.code);
  await check(page, `${P} another sign-in is read from its top`, was > 0 && c2 && (await roomOf(page)).scroll === 0, JSON.stringify([was, await roomOf(page)]));
  await page.setViewportSize(full);
  await sleep(300);

  // Neither way to copy works: then it doesn't say so.
  await page.evaluate(() => { window.__copy = [navigator.clipboard && navigator.clipboard.writeText, document.execCommand]; if (navigator.clipboard) navigator.clipboard.writeText = () => Promise.reject(new Error('no')); document.execCommand = () => false; });
  const [tab] = await Promise.all([page.context().waitForEvent('page', { timeout: 6000 }).catch(() => null), page.tap('#signin-card [data-si="open"]')]);
  const said = await cardIs(page, (v) => v && v.say, 3000);
  await check(page, `${P} not copied: it says to type the code, and the page opens`, said && said.say === 'Could not copy. Type the code.' && !!tab, JSON.stringify([said, !!tab]));
  if (tab) await tab.close();
  await page.bringToFront();
  await page.tap('#signin-card [data-si="copy"]');
  await check(page, `${P} ... nor for the link, or anything else`, await waitFor(() => page.evaluate(() => { const t = [...document.querySelectorAll('.toast')].map((e) => e.textContent); return t.includes('Could not copy the link.') && !t.includes('Link copied'); }), 3000));
  await page.evaluate(() => { document.getElementById('toast-container').textContent = ''; copyText('x', () => showToast('Copied')); });
  await check(page, `${P} ... for which a message says it`, await waitFor(() => page.evaluate(() => { const t = [...document.querySelectorAll('.toast')].map((e) => e.textContent).join(); return /Could not copy/.test(t) && !/Copied/.test(t); }), 3000));
  await page.evaluate(() => { if (navigator.clipboard) navigator.clipboard.writeText = window.__copy[0]; document.execCommand = window.__copy[1]; document.getElementById('toast-container').textContent = ''; });
  await h.key('ctrl-c');
  await settledShell(page, h);

  // An agent asks while its sign-in waits: the answers are what is needed first.
  // (By its name it is known as one.)
  fs.mkdirSync(path.join(OUT, 'asks'), { recursive: true });
  const ag = js('asks/claude', `#!${process.execPath}
const o=process.stdout;process.stdin.setRawMode(true);let mode='q';
const L=()=>{const c=o.columns,r='─'.repeat(c),u=mode==='c'?'https://claude.ai/oauth/authorize?response_type=code&client_id=c1&state=abc9&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback':'https://us-east-1.signin.aws.amazon.com/v1/authorize?response_type=code&client_id=c1&state=abc9&redirect_uri=http%3A%2F%2F127.0.0.1%3A3999%2Fcb',b=['● Open this page:',''];for(let i=0;i<u.length;i+=c-4)b.push('  '+u.slice(i,i+c-4));
if(mode!=='q')return[...b,'',mode==='c'?'Then paste the code here:':'Waiting for the browser...','',r,'❯ ',r,'  ? for shortcuts'];
return[...b,'',r,' Bash command','','   touch x','','Do you want to proceed?',' ❯ 1. Yes','   2. Yes, and don\\'t ask again','   3. No, and tell Claude what to do (esc)','','Esc to cancel · Tab to amend'];};
const draw=()=>{const l=L();while(l.length<o.rows)l.unshift('');o.write('\\x1b[H'+l.slice(-o.rows).map((t,i)=>'\\x1b['+(i+1)+';1H\\x1b[2K'+t).join('')+(mode==='q'?'\\x1b['+(o.rows-6)+';2H':'\\x1b['+(o.rows-2)+';3H'))};
o.write('\\x1b[?1049h');o.on('resize',draw);draw();process.stdin.on('data',(d)=>{d=String(d);if(d==='\\x03'){o.write('\\x1b[?1049l');process.exit(0)}if('qnc'.includes(d)){mode=d;draw()}});`);
  fs.chmodSync(ag, 0o755);
  await paste(x.i, `clear; ${ag}`);
  const asked = await waitFor(async () => (await card(page)) && await page.evaluate(() => document.getElementById('chat-view').classList.contains('agent-asking')), 10000, 200);
  await check(page, `${P} an agent's question and a sign-in at once`, asked, JSON.stringify([await card(page), await tail(h, 8)]));
  const reach = () => page.evaluate(() => { let n = 0; const all = [...document.querySelectorAll('#cc-menu-opts button')]; for (const b of all) { b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(), e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); if (e && b.contains(e)) n++; } return [n, all.length]; });
  if (asked) for (const [width, height] of [[390, 664], [390, 420], [320, 300]]) {
    let r = null;
    await page.setViewportSize({ width, height });
    await waitFor(async () => { r = await reach(); return r[0] === 3; }, 5000, 200);
    const c = await roomOf(page);
    await check(page, `${P} ${width}x${height}: every answer can be tapped, and the card is there`, r && r[0] === 3 && r[1] === 3 && c && c.clear && (height > 420 || c.short), JSON.stringify([r, c]));
    await shot(page, `phone-asks-${height}`);
  }
  // Something is typed in the card, or it was opened by hand, and then it asks.
  const F = '#signin-card [data-si="field"]', says = (m) => page.evaluate((m) => ntSend(m), m);
  const asking = (on) => waitFor(async () => (await page.evaluate(() => document.getElementById('chat-view').classList.contains('agent-asking'))) === on, 5000);
  const answers = async () => { let r = null; await waitFor(async () => { r = await reach(); return r[0] === 3 && r[1] === 3; }, 5000, 200); return r && r[0] === 3 && r[1] === 3; };
  if (asked) for (const [width, height] of [[390, 520], [390, 420], [390, 330]]) {
    const N = `${P} ${width}x${height}:`;
    await page.setViewportSize({ width, height });
    await says('n');
    await asking(false);
    await sleep(600);
    if ((await roomOf(page)).short) await press('show');
    await says('q');
    await asking(true);
    await check(page, `${N} it asks while the card is open: every answer can be tapped`, await answers(), JSON.stringify([await reach(), await roomOf(page)]));
    await says('n');
    await asking(false);
    await sleep(600);
    if ((await roomOf(page)).short) await press('show');
    await page.focus(F);
    await page.keyboard.type('half typed');
    await says('q');
    await asking(true);
    await sleep(400);
    let r = await roomOf(page);
    await check(page, `${N} ... while it is typed in, the field stays, with a way to fold it`, r && !r.short && (r.show === 'Less' || await answers()) && await page.evaluate((f) => document.activeElement === document.querySelector(f), F), JSON.stringify(r));
    if (r && r.show === 'Less') await press('show'); else await page.evaluate(() => document.activeElement.blur());
    const all = await answers();
    r = await roomOf(page);
    const line = await page.evaluate(() => { const e = document.querySelector('#signin-card [data-si="kept"]'); return e.offsetParent ? e.textContent : ''; });
    await check(page, `${N} ... then every answer can be tapped, and it says that something is typed`, all && r && r.clear && (!r.short || /not sent/.test(line)), JSON.stringify([all, r, line]));
    if (height === 420) await shot(page, 'phone-asks-typed');
    await says('n');
    await asking(false);
    await sleep(600);
    await check(page, `${N} ... answered, it is there as it was typed`, await page.inputValue(F) === 'half typed' && (await card(page) || {}).field === 'half typed', JSON.stringify([await card(page), await roomOf(page)]));
    await page.fill(F, '');
    await page.evaluate(() => document.activeElement.blur());
  }
  await page.setViewportSize(full);
  // A code would go into its message box: no field for one here.
  if (asked) {
    await says('c');
    const c = await cardIs(page, (v) => v && v.host === 'claude.ai');
    await check(page, `${P} above an agent's message box there is no field for a code`, c && c.field === null && /as a message/.test(c.note), JSON.stringify([await card(page), await tail(h, 8)]));
  }
  await page.setViewportSize(full);
  await h.key('ctrl-c');
  await settledShell(page, h);
  await page.context().unroute(/^https:\/\/(?!127)/);
};

// Begun while the page was not looking: in the background, or on a computer.
scenarios.signin_later = async (page, h, w) => {
  if (WIN || AGENTS.length) return;
  const P = 'signin begun elsewhere:', browser = page.context().browser();
  await signinPages(page.context());
  const x = await freshWindow(page, h, w);
  const vis = (v) => page.evaluate((v) => { for (const [k, g] of [['visibilityState', () => v], ['hidden', () => v === 'hidden']]) Object.defineProperty(document, k, { configurable: true, get: g }); document.dispatchEvent(new Event('visibilitychange')); }, v);
  for (const [kind, away] of [['--tool=aws', 4000], ['code', 2500], ['device --hold', 2500]]) {
    const K = kind.split(' ')[0].replace('--tool=', '');
    await settledShell(page, h);
    await sleep(400);
    await vis('hidden');
    await sleep(300);
    await paste(x.i, signinRun(kind));
    await sleep(away); // longer than its text can be ahead of the news of it
    await check(page, `${P} ${K}: nothing is learned in the background`, await page.evaluate(() => !!nativeTerm.pane && nativeTerm.pane.fg === 'shell'), JSON.stringify(await page.evaluate(() => nativeTerm.pane)));
    await vis('visible');
    await check(page, `${P} ${K}: back at the page, its card is there`, !!(await cardIs(page, (v) => v)), JSON.stringify([await page.evaluate(() => [nativeTerm.pane, signinCard && [...signinCard.watch.ended.values()].map((m) => [...m])]), await tail(h)]));
    await h.key('ctrl-c');
    await check(page, `${P} ${K}: and goes with it`, await waitFor(async () => !(await card(page)), 5000));
  }
  // One that waits ends in the background, and another program is started, under
  // a prompt that can't be told from an agent's box. What was shown is not its.
  if (process.platform === 'linux') {
    const js = path.join(OUT, 'signin-dev.js');
    fs.writeFileSync(js, `const c=process.argv[2];console.log(c?'! First copy your one-time code: '+c+'\\nPress Enter to open github.com in your browser...':'? Where do you use GitHub?\\n> GitHub.com\\n  Other');setInterval(()=>{},1e6)`);
    const none = async (ms) => { let on = null; for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) on = on || await card(page); return !on; };
    const seen = async () => JSON.stringify([await card(page), await page.evaluate(() => [nativeTerm.pane, [...signinCard.watch.jobs.values()].map((j) => [j.front, [...j.had], [...j.over]])]), await tail(h)]);
    await settledShell(page, h);
    await setText(page, "OLD=$PS1; PS1='❯ '; clear"); await sendIt(page);
    await sleep(600);
    await paste(x.i, `node ${js} FAKE-0001`);
    await check(page, `${P} a code that waits`, (await cardIs(page, (v) => v && v.code) || {}).code === 'FAKE-0001', await seen());
    await sleep(500);
    await vis('hidden');
    await sleep(300);
    await api(`/api/key/${S}/${x.i}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: 'C-c' }) });
    await sleep(600);
    await paste(x.i, `node ${js}`);
    await sleep(1200);
    await vis('visible');
    await check(page, `${P} ... it ended in the background: no card for the next program`, await waitFor(async () => !(await card(page)), 2500) && await none(4500), await seen());
    await h.key('ctrl-c');
    await waitFor(() => page.evaluate(() => paneFg() === 'shell'), 5000);
    // Back at the page, a file shown at once, then a program.
    fs.writeFileSync(path.join(OUT, 'dev.md'), 'open https://github.com/login/device and enter the code FAKE-0002\n');
    await vis('hidden'); await sleep(600); await vis('visible'); await sleep(700);
    await paste(x.i, `cat ${path.join(OUT, 'dev.md')}`);
    await sleep(2500);
    await paste(x.i, `node ${js}`);
    await waitFor(() => page.evaluate(() => paneFg() === 'program'), 5000);
    await check(page, `${P} ... nor one from a file shown right after the return`, await none(3000) && /FAKE-0002/.test((await x.cap()).replace(/\s/g, '')), await seen());
    await h.key('ctrl-c');
    await waitFor(() => page.evaluate(() => paneFg() === 'shell'), 5000);
    // And with nothing between them but the end of the first one.
    await paste(x.i, `cat ${path.join(OUT, 'dev.md')}; node ${js} FAKE-0003`);
    await check(page, `${P} ... its own is there at once`, (await cardIs(page, (v) => v && v.code) || {}).code === 'FAKE-0003', await seen());
    await sleep(2500);
    await check(page, `${P} ... and stays`, (await card(page) || {}).code === 'FAKE-0003', await seen());
    await h.key('ctrl-c');
    await waitFor(() => page.evaluate(() => paneFg() === 'shell'), 5000);
    await setText(page, 'PS1=$OLD; clear'); await sendIt(page);
    await sleep(600);
  }
  await page.evaluate(() => { delete document.visibilityState; delete document.hidden; });

  // In a wide terminal, then opened here. tmux gives a page only what is on the
  // screen, so the address or the code is above it. On upteld the page has all of
  // it, but the cursor's line is cut where the narrower screen ends: a question
  // there can't be read any more (docs/limitations.md), an address can.
  const asked = [], log = (k) => path.join(OUT, `signin-wide-${k}.jsonl`);
  for (const k of ['aws', 'code', 'device']) fs.rmSync(log(k), { force: true });
  page.on('request', (r) => { if (/\/api\/capture\/.*scrollback=300$/.test(r.url())) asked.push(r.url()); });
  for (const kind of ENGINE === 'tmux' ? ['--tool=aws', 'code', 'device --hold'] : ['--tool=aws']) {
    const K = kind.split(' ')[0].replace('--tool=', ''), name = `e2e-wide-${K}`, i = await newWindow(name);
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    let there = false;
    try {
      await signinPages(ctx);
      const d = await ctx.newPage();
      await d.addInitScript(() => { try { localStorage.setItem('hb.chatView', '0'); } catch (_) {} });
      await d.goto(`${BASE}/?s=${S}&i=${i}`);
      await waitFor(() => d.evaluate(() => !!(nativeTerm.term && nativeTerm.ws && nativeTerm.ws.readyState === 1 && nativeTerm.pane)), 15000, 200);
      await sleep(400);
      await paste(i, `clear; ${signinRun(kind, log(K))}`);
      there = await cardIs(d, (v) => v);
      await check(d, `${P} ${K}: on the computer there is a card`, there, JSON.stringify(await capture(i)));
    } finally { await ctx.close(); }
    await page.evaluate(() => { if (currentSession !== null) goBack(); });
    await page.waitForFunction((n) => [...document.querySelectorAll('.window-title')].some((e) => e.textContent === n), name, { timeout: 10000 });
    asked.length = 0;
    await h.openWindow(name);
    const c = await cardIs(page, (v) => v, 8000);
    await check(page, `${P} ${K}: opened on the phone it has the same`, c && there && c.host === there.host && c.code === there.code && c.href === there.href, JSON.stringify([c, there, await tail(h, 20)]));
    await sleep(2500);
    await check(page, `${P} ${K}: it stays, and the server was asked at most once`, !!(await card(page)) && asked.length <= 1 && (ENGINE === 'tmux' || !asked.length), JSON.stringify([asked, await card(page)]));
    await page.setViewportSize({ width: 390, height: 420 });
    await sleep(1800);
    await check(page, `${P} ${K}: also with the keyboard up`, !!(await roomOf(page)), JSON.stringify(await tail(h, 20)));
    await page.setViewportSize({ width: 390, height: 664 });
    await sleep(600);
    if (K === 'device') await h.key('ctrl-c'); // the others are finished from here
    else await pasteIn(page, K === 'code' ? 'e2eWIDEcode4711' : backTo(log(K), 'e2eWIDEcode4711'));
    if (K !== 'device') await check(page, `${P} ${K}: it is finished from here`, await waitFor(() => logOf(log(K)).some((l) => l.code === secretHash('e2eWIDEcode4711')), 6000), JSON.stringify([await card(page), await tail(h, 20)]));
    await check(page, `${P} ${K}: and goes with the program`, await waitFor(async () => !(await card(page)), 5000), JSON.stringify(await card(page)));
  }
  // A program that waits for nothing: asked for once, and there is no card.
  if (ENGINE === 'tmux') {
    const i = await newWindow('e2e-wide-none');
    await paste(i, 'sleep 30');
    await page.evaluate(() => { if (currentSession !== null) goBack(); });
    await page.waitForFunction((n) => [...document.querySelectorAll('.window-title')].some((e) => e.textContent === n), 'e2e-wide-none', { timeout: 10000 });
    asked.length = 0;
    await h.openWindow('e2e-wide-none');
    await sleep(4000);
    await check(page, `${P} nothing to sign in to: one question to the server, no card`, asked.length === 1 && !(await card(page)), JSON.stringify(asked));
    await h.key('ctrl-c');
  }
  await page.context().unroute(/^https:\/\/(?!127)/);
};

let curScenario = '';
// ---- main -------------------------------------------------------------------
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  let srv, px, browser, model;
  const w = {};
  try {
    if (AGENTS.includes('opencode')) model = require('./fake-model').start(MODEL_PORT);
    srv = await startServer();
    px = proxy.start(PROXY_PORT, PORT, DELAY);
    w.shell = await newWindow('e2e-shell');
    w.agent = await newWindow('e2e-agent');
    w.agent2 = await newWindow('e2e-agent2');
    await sleep(1200);
    await paste(w.agent, withEnv('FAKE_WORK_MS', 2500, 'node e2e/fake-agent.js'));
    await paste(w.agent2, withEnv('FAKE_WORK_MS', 1500, 'node e2e/fake-agent.js'));
    if (REAL) w.claude = await newWindow('e2e-claude', 'claude');
    // (Before OpenCode has a database, one that waits in this folder would take
    // the typed one's conversation for its own.)
    for (const a of AGENTS) if (a !== 'agy' && (!ONLY || ONLY.includes('agent') || ONLY.includes(`agent_${a}`))) w[a] = await newWindow(`e2e-${a}`, a);
    w.fakerepl = await newWindow('e2e-fakerepl', 'fakerepl');
    w.links = await newWindow('e2e-links');
    w.size = await newWindow('e2e-size');
    await sleep(1500);

    browser = await playwright[args.browser || 'chromium'].launch({ headless: !args.headed });
    // E2E_VIEW_H: a shorter viewport, like the phone with its keyboard up.
    const dev = { ...devices['iPhone 13'] };
    if (process.env.E2E_VIEW_H) dev.viewport = { ...dev.viewport, height: +process.env.E2E_VIEW_H };
    const ctx = await browser.newContext(dev);
    const page = await ctx.newPage();
    const errors = [];
    // The preview fixture's own attempt to reach /api is meant to be blocked;
    // WebKit reports that as a page error.
    await page.addInitScript(() => {
      addEventListener('unhandledrejection', (e) => console.log('[hb] rejection: ' + (e.reason && (e.reason.stack || e.reason.message || e.reason))));
      addEventListener('error', (e) => console.log('[hb] error: ' + e.message + ' @ ' + e.filename + ':' + e.lineno + ' ' + (e.error && e.error.stack)));
    });
    page.on('pageerror', (e) => { if (!/\/api\/windows due to access control/.test(e.message)) { errors.push(e.message); console.log(`  page error in ${curScenario}: ${e.message}\n${(e.stack || '').split('\n').slice(0, 4).join('\n')}`); } });
    page.on('console', (m) => { if (!process.env.E2E_DEBUG && /^\[hb\] (error|rejection)/.test(m.text())) console.log('  page:', m.text().slice(0, 3000)); });
    if (process.env.E2E_DEBUG) {
      page.on('console', (m) => { if (/\[hb\]/.test(m.text())) console.log('  page:', m.text()); });
      await page.addInitScript(() => { window.__hbDebug = true; });
    }
    // Chat view on from the first load. (Setting it and then reloading aborts
    // the live-reload EventSource mid-connect, which WebKit reports as a page
    // error.)
    await page.addInitScript(() => { try { localStorage.setItem('hb.chatView', '1'); } catch (_) {} });
    if (args.feed) {
      await page.addInitScript((none) => {
        const add = EventTarget.prototype.addEventListener;
        WebSocket.prototype.addEventListener = function (t, f, o) {
          return add.call(this, t, t !== 'message' ? f : (e) => {
            if (typeof e.data === 'string') return f(e);
            const m = JSON.parse(new TextDecoder().decode(e.data));
            if (m.type !== 'pane') return f(e);
            if (!none) f({ data: new TextEncoder().encode(JSON.stringify({ ...m, fg: m.alt ? 'program' : null, cmd: null, agent: null, noEcho: null })).buffer });
          }, o);
        };
      }, args.feed === 'none');
    }
    await page.goto(BASE);
    await page.waitForSelector('.window-name', { timeout: 15000 });
    const h = helpers(page);
    for (const [name, fn] of Object.entries(scenarios)) {
      curScenario = name;
      if (ONLY && !ONLY.includes(name) && !ONLY.includes(name.split('_')[0])) continue; // links: links_files and links_cards too
      if (name.startsWith('real') && !REAL) continue;
      const ag = /^agent_([a-z]+)/.exec(name);
      if (ag && !AGENTS.includes(ag[1])) continue;
      const t0 = Date.now();
      try { await fn(page, h, w, { proxy: px }); }
      catch (e) { await check(page, `${name}: threw`, false, e.message.split('\n')[0]); }
      console.log(`-- ${name} (${Date.now() - t0}ms)`);
    }
    await check(page, 'no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  } catch (e) {
    results.push({ name: 'harness', ok: false, detail: e.stack });
  } finally {
    if (browser) await browser.close();
    if (px) px.close();
    if (model) { model.close(); model.closeAllConnections(); }
    if (srv) srv.kill('SIGTERM');
    if (ENGINE === 'tmux') endTmux({ ...process.env, TMUX_TMPDIR: path.join(OUT, `tmux-${process.pid}`) });
    try { execFileSync(process.execPath, [path.join(ROOT, 'bin/uptel'), `--ns=${NS}`, 'shutdown'], { stdio: 'ignore', timeout: 10000 }); } catch (_) {}
  }
  let fails = 0;
  for (const r of results) {
    if (!r.ok) fails++;
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? '  -- ' + r.detail : ''}`);
    if (r.seen) console.log(`      seen: ${r.seen}`);
  }
  console.log(`\n${results.length - fails}/${results.length} passed${fails ? '; screenshots in ' + OUT : ''}`);
  process.exit(fails ? 1 : 0);
})();
