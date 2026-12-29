#!/usr/bin/env node
// A monkey: taps, types, swipes, goes back, loses the network and restarts the
// server at random, and after every step checks what must always hold (the back
// stack, open layers, the terminal on screen against the real one, the list
// against the server...). It knows no single feature, so a new sheet or viewer
// is covered as soon as it opens with pushOverlay(). Self-contained: its own
// server, engine, files and records in a temp folder.
//
//   node e2e/monkey.js [--engine=native|tmux] [--profile=phone|desk] [--seed=N]
//                      [--steps=N] [--secs=N] [--out=DIR] [--port=N] [--verbose]
//   node e2e/monkey.js ... --replay=FILE [--keep=1,2,5-9]
//
// The same seed makes the same choices. What a choice meets still depends on
// timing, so every step taken is written to actions.json in --out as it is
// taken: replay that file, then --keep fewer and fewer of its entries until
// only the ones that matter are left. Exits 1 when a check failed.
//
// Whatever it types runs in a restricted shell (safe-shell below) that has a
// handful of harmless programs and cannot name a file outside its folder.

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { chromium, devices } = require('playwright');
const { hashPassphrase } = require('../lib/hearthd/guard');
const { adminPaths } = require('../lib/hearthd/admin');
const { makeFiles, FOLDERS } = require('./monkey-files');
const { endTmux } = require('../scripts/lib/end-tmux');

if (process.platform === 'win32') { console.error('The monkey needs a restricted bash: Linux or macOS only.'); process.exit(2); }

const ROOT = path.resolve(__dirname, '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));
const ENGINE = args.engine || 'native';
const PROFILE = args.profile || 'phone';
const PHONE = PROFILE === 'phone';
const SEED = Number(args.seed || 1);
const STEPS = Number(args.steps || 250);
const SECS = Number(args.secs || 75);
if (!['native', 'tmux'].includes(ENGINE) || !['phone', 'desk'].includes(PROFILE) || ![SEED, STEPS, SECS].every(Number.isFinite)) {
  console.error('usage: node e2e/monkey.js [--engine=native|tmux] [--profile=phone|desk] [--seed=N] [--steps=N] [--secs=N] [--replay=FILE] [--keep=1,2,5-9] [--out=DIR]');
  process.exit(2);
}
const TAG = `${ENGINE}-${PROFILE}-${SEED}`;
const OUT = path.resolve(args.out || path.join(os.tmpdir(), 'hearthbay-monkey', TAG));
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-mk-'));
const NS = `mk-${process.pid}`;
const S = 'claude-hub';
const PASS = 'correct horse 9';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = JSON.stringify;

// ---- choices ------------------------------------------------------------------
// Each step has its own generator, so a step that finds nothing to do does not
// shift the choices of the ones after it.

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^ (h >>> 16)) >>> 0;
}
class Choices {
  constructor(step) { this.key = `${SEED}:${step}`; this.n = 0; }
  chance() { return hash(`${this.key}:${this.n++}`) / 4294967296; }
  int(a, b) { return a + Math.floor(this.chance() * (b - a + 1)); }
  pick(list) { return list[Math.floor(this.chance() * list.length)]; }
  // From things on screen: the same one again even when others came or went.
  from(list, name = String) {
    const at = this.n++;
    let best = null;
    let top = -1;
    for (const x of list) { const h = hash(`${this.key}:${at}:${name(x)}`); if (h > top) { top = h; best = x; } }
    return best;
  }
}

// ---- findings -----------------------------------------------------------------

let cleaning = null;
const actions = [];
const found = new Map();
let step = 0;
let fatal = false;
let page = null;
let second = null;
let context = null;
let cdp = null;
let browser = null;

function violation(kind, detail) {
  if (cleaning) return; // everything is being taken away
  const text = String(detail);
  const key = `${kind}|${text.replace(/\d+/g, '#').slice(0, 110)}`;
  const seen = found.get(key);
  if (seen) { seen.times++; return; }
  const v = { kind, step, action: actions.length - 1, times: 1, detail: text.slice(0, 1200), last: actions.slice(-10).map((a) => j(a).slice(0, 200)) };
  found.set(key, v);
  console.log(`\nVIOLATION [${TAG} step ${step}, action ${v.action}] ${kind}: ${v.detail.slice(0, 600)}\n  last actions:\n    ${v.last.join('\n    ')}`);
  if (page && !page.isClosed()) page.screenshot({ path: path.join(OUT, `${found.size}-${kind}.png`), timeout: 2500 }).catch(() => {});
}
function saveActions() { fs.writeFileSync(path.join(OUT, 'actions.json'), `[\n${actions.map((a) => j(a)).join(',\n')}\n]\n`); }

// ---- the machine it runs on ------------------------------------------------------

const files = path.join(DIR, 'work');
const bin = path.join(DIR, 'bin');
const safeShell = path.join(DIR, 'safe-shell');
const env = { ...process.env };
// Nothing of the person running this: not their settings, not their terminals.
for (const k of Object.keys(env)) if (/^(HEARTHBAY_|HEARTHD_|HEARTH_|TMUX|TTYD_|PUSH_|FILEBROWSER_|NODE_OPTIONS$|NODE_PATH$)/.test(k)) delete env[k];
Object.assign(env, {
  HEARTHBAY_ENGINE: ENGINE, HEARTHBAY_HOST: '127.0.0.1', HEARTHBAY_HEARTHD_NS: NS, HEARTHBAY_TMUX_MIRROR: '0', PUSH_ENABLED: '0', HEARTHBAY_USAGE: '0',
  HEARTHD_STATE_DIR: path.join(DIR, 'state'), TMUX_TMPDIR: DIR, UPLOAD_DIR: path.join(DIR, 'up'), HOME: path.join(DIR, 'home'), USERPROFILE: path.join(DIR, 'home'),
  // On Windows the daemon is normally started outside this process's environment.
  HEARTHD_SPAWN: 'detached',
  HEARTHBAY_AGENT_SESSIONS_DIR: path.join(DIR, 'records'), HEARTHBAY_SESSION_CWD: files, HEARTHBAY_ADMIN_DIR: path.join(DIR, 'admin'),
  CLAUDE_CONFIG_DIR: path.join(DIR, 'claude'), HEARTHBAY_AGENTS_FILE: path.join(DIR, 'agents.json'),
  HEARTHBAY_PUBLIC_URL: 'https://workstation.example.ts.net',
  SHELL: safeShell, HEARTHBAY_HEARTHD_SHELL: safeShell,
  // The New terminal sheet offers every shell it finds. The real ones are taken
  // off the list: the monkey picks from it and then types.
  HEARTHBAY_SHELLS: j({
    ...Object.fromEntries(['bash', 'zsh', 'fish', 'nu', 'pwsh', 'sh', 'ksh', 'dash'].map((id) => [id, null])),
    other: { label: 'Other shell', cmd: safeShell },
  }),
});

function makeMachine() {
  for (const d of [files, bin, env.HOME, env.UPLOAD_DIR]) fs.mkdirSync(d, { recursive: true });
  makeFiles(files);
  // Restricted bash: no "/" in a command, no redirection, no other PATH. It
  // ignores its arguments, so nothing can be passed in behind it.
  fs.writeFileSync(path.join(DIR, 'rc'), "PS1='mk$ '; unset PROMPT_COMMAND HISTFILE\n");
  fs.writeFileSync(safeShell, `#!/bin/bash\nexport PATH='${bin}' HOME='${env.HOME}' TERM="\${TERM:-xterm-256color}"\nexec /bin/bash --noprofile --rcfile '${DIR}/rc' -r -i\n`, { mode: 0o755 });
  for (const tool of ['cat', 'date', 'echo', 'head', 'ls', 'seq', 'sleep', 'tail', 'wc']) {
    const at = ['/bin/', '/usr/bin/'].map((d) => d + tool).find((f) => fs.existsSync(f));
    if (at) fs.symlinkSync(at, path.join(bin, tool));
  }
  const program = (name, file, settings) => fs.writeFileSync(path.join(bin, name),
    `#!${process.execPath}\nObject.assign(process.env, ${j(settings)});\nrequire(${j(path.join(__dirname, file))});\n`, { mode: 0o755 });
  program('claude', 'fake-agent.js', { FAKE_WORK_MS: '1200', FAKE_FILES: 'board.kicad_pcb,part.stl:3,page.html,notes.md' });
  program('fake-repl-agent', 'fake-repl-agent.js', { FAKE_WORK_MS: '1200' });
  fs.writeFileSync(env.HEARTHBAY_AGENTS_FILE, j({
    fakerepl: { label: 'FakeREPL', cmd: 'fake-repl-agent', process: '/fake-repl-agent/', prompt: '>', box: 'line', choice: 'enter', commands: ['/help  Show', '/pick  Choose', '/quit  Leave'] },
  }));
  // Conversations to continue: one here, one whose folder is gone.
  const talks = path.join(env.CLAUDE_CONFIG_DIR, 'projects', '-monkey');
  fs.mkdirSync(talks, { recursive: true });
  [[files, 'Make the "gripper" bracket <b>thicker</b>'], [path.join(DIR, 'gone'), 'Print the old housing again']].forEach(([cwd, text], i) => {
    const id = `${i + 1}1111111-2222-4333-8444-555555555555`;
    const file = path.join(talks, `${id}.jsonl`);
    fs.writeFileSync(file, `${j({ type: 'user', cwd, sessionId: id, uuid: `u${i}`, timestamp: new Date().toISOString(), message: { role: 'user', content: text } })}\n`);
    const old = new Date(Date.now() - 3 * 3600e3);
    fs.utimesSync(file, old, old);
  });
}

// Administrator terminals exist on the native engine only. They run the same
// restricted shell and no more rights than the monkey has.
let adminDaemon = null;
async function startAdmin() {
  const p = adminPaths({ ns: NS, env });
  fs.mkdirSync(path.dirname(p.passphrase), { recursive: true });
  fs.writeFileSync(p.passphrase, await hashPassphrase(PASS));
  adminDaemon = spawn(process.execPath, [path.join(ROOT, 'lib', 'hearthd', 'hearthd.js'), `--ns=${p.ns}`, `--state-dir=${p.stateDir}`, `--guard=${p.passphrase}`, `--parent-pid=${process.pid}`],
    { cwd: ROOT, env, stdio: 'ignore' });
  for (let i = 0; i < 100 && !fs.existsSync(p.token); i++) await sleep(100);
}

let base = '';
let port = 0;
let server = null;
let serverUp = false;
let serverSince = 0;
let stopping = false;
const serverLog = () => path.join(OUT, 'server.log');
async function startServer() {
  const log = fs.openSync(serverLog(), 'a');
  stopping = false;
  const me = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env: { ...env, HEARTHBAY_PORT: String(port) }, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  server = me;
  me.on('exit', (code, signal) => { if (me === server && serverUp && !stopping) { serverUp = false; violation('server-died', `exit ${code} ${signal}`); fatal = true; } });
  // Its own exit ends the wait: something else may answer on a port given with --port.
  for (let i = 0; i < 130 && me.exitCode === null; i++) {
    try { if ((await fetch(`${base}/api/hostname`)).ok) { await sleep(50); if (me.exitCode !== null) break; serverUp = true; serverSince = Date.now(); return; } } catch (_) { /* not yet */ }
    await sleep(150);
  }
  throw new Error(`the server did not start:\n${fs.readFileSync(serverLog(), 'utf8').slice(-2000)}`);
}
async function stopServer(signal) {
  const p = server;
  if (!p || p.exitCode !== null || p.signalCode) return;
  stopping = true;
  serverUp = false;
  const ended = new Promise((r) => { p.on('exit', r); });
  p.kill(signal);
  await Promise.race([ended, sleep(4000)]);
  if (p.exitCode === null && !p.signalCode) {
    violation('server-hangs', `still running 4 s after ${signal}`);
    p.kill('SIGKILL');
    await ended;
  }
}

async function api(where, options) {
  try {
    const r = await fetch(base + where, options);
    const text = await r.text();
    if (r.status >= 500) violation('api-5xx', `${(options && options.method) || 'GET'} ${where} ${r.status} ${text.slice(0, 150)}`);
    try { return JSON.parse(text); } catch (_) { return text; }
  } catch (_) { return null; } // the server is being restarted
}
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: j(body) });
async function terminals() { const w = await api('/api/windows'); return Array.isArray(w) ? w : []; }
const nameOf = (w) => `${w.session}:${w.index}`;

// ---- the network -----------------------------------------------------------------

let offline = false;
const moves = []; // the page's last moves through history
let shakyUntil = 0; // failed requests and dropped sockets are expected until then
async function online() {
  await context.setOffline(false);
  shakyUntil = Date.now() + 4000; // before the flag: what failed until now is reported a little later
  offline = false;
}
const networkFine = () => serverUp && !offline && Date.now() > shakyUntil;

// ---- what it does ------------------------------------------------------------------

const TEXTS = ['hello', 'ls', 'cat notes.md', 'h\u00e9llo w\u00f6rld', '\u65e5\u672c\u8a9e\u30c6\u30b9\u30c8', '\u{1f680}\u{1f469}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466} emoji', '\u202Ertl',
  'echo "a b"', '/', '/mo', '@', 'x'.repeat(300), 'line1\nline2\nline3', '\u0000\u0001\u001b[31mred', '\t', '$(date)', '<b>bold</b>', '{"type":"resize","cols":1}',
  '1', '2', 'ask', 'seq 1 300', 'sleep 3', 'claude', 'fake-repl-agent', 'exit', '```js\ncode\n```', '   ', 'q', '\\', '!'];
const PROMPTS = [...TEXTS, 'ask', 'ask', '/model', 'claude', 'fake-repl-agent'];
const KEYS = ['Enter', 'Enter', 'Escape', 'Tab', 'Shift+Tab', 'ArrowUp', 'ArrowDown', 'Backspace', 'Control+c', 'Control+a', 'Shift+Enter', 'Home', 'End', 'PageUp', 'Control+l', 'Delete'];
const SIZES = PHONE ? [[393, 659], [393, 659], [393, 340], [659, 393], [320, 568], [844, 390]]
  : [[1440, 900], [1440, 900], [1024, 768], [899, 700], [901, 700], [600, 900], [1920, 1080]];
const MOST_TERMINALS = 10; // a small machine stays quick enough to test

// In the page: the controls a finger would really hit.
const findControls = () => {
  const out = [];
  const seen = {};
  for (const e of document.querySelectorAll('button,select,input,textarea,a[href],.window-card,.file-row,.sheet.open,summary,#touch-overlay')) {
    if (e.disabled) continue;
    const r = e.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    let x = r.left + r.width / 2;
    let y = r.top + Math.min(r.height / 2, 300);
    if (e.classList.contains('sheet')) { x = r.left + r.width / 2; y = r.top + 6; } // beside the card: the backdrop
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
    const hit = document.elementFromPoint(x, y);
    if (!hit || !(hit === e || e.contains(hit))) continue;
    // (A section's own label counts its terminals: another one each time.)
    const label = e.dataset.section || e.getAttribute('aria-label') || e.dataset.ck || e.dataset.key || e.dataset.ws || e.dataset.tool || (e.textContent || '').trim().slice(0, 30) || e.className;
    const what = e.id ? `#${e.id}` : `${e.tagName.toLowerCase()}|${label}`;
    seen[what] = (seen[what] || 0) + 1;
    out.push({ what, nth: seen[what], x, y });
  }
  return out;
};
async function chooseControl(c) {
  const list = await page.evaluate(findControls);
  if (!list.length) return null;
  const name = (x) => `${x.what}/${x.nth}`;
  if (c.chance() < 0.5) return pickOf(c.from(list, name));
  // Else a kind first, so 300 file rows do not crowd out one Close button.
  const kind = (x) => (x.what.startsWith('#') ? x.what : x.what.split('|')[0]);
  const k = c.from([...new Set(list.map(kind))]);
  return pickOf(c.from(list.filter((x) => kind(x) === k), name));
}
const pickOf = (x) => ({ what: x.what, nth: x.nth });
async function findControl(a) {
  const list = await page.evaluate(findControls);
  return list.find((x) => x.what === a.what && x.nth === a.nth) || list.find((x) => x.what === a.what);
}
const tapAt = (p) => (PHONE ? page.touchscreen.tap(p.x, p.y) : page.mouse.click(p.x, p.y));
const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
const layers = () => page.evaluate(() => backStack.map((e) => e.name));
const inPage = (fn, arg) => page.evaluate(fn, arg);

// Each action: how often, choose its arguments (null: nothing to do now), run
// it (MISS: what it needs is not on screen). Arguments go into the log, so a
// replay needs no choices.
const MISS = 'miss';
const ACTIONS = {
  tap: { weight: 34, choose: chooseControl, async run(a) { const at = await findControl(a); if (!at) return MISS; return tapAt(at); } },
  doubleTap: {
    weight: 4, choose: chooseControl,
    async run(a) { const at = await findControl(a); if (!at) return MISS; await tapAt(at); return tapAt(at); },
  },
  hold: {
    weight: 3, choose: chooseControl,
    async run(a) {
      const at = await findControl(a);
      if (!at) return MISS;
      if (PHONE) { await touch('touchStart', [{ x: at.x, y: at.y }]); await sleep(620); await touch('touchEnd', []); return null; }
      await page.mouse.move(at.x, at.y); await page.mouse.down(); await sleep(620); return page.mouse.up();
    },
  },
  swipe: {
    weight: 5,
    choose(c) {
      const v = page.viewportSize();
      const [dx, dy] = c.pick([[0, -200], [0, 200], [-150, 0], [150, 0]]);
      return { x: c.int(5, v.width - 5), y: c.int(60, v.height - 40), dx, dy };
    },
    async run(a) {
      if (!PHONE) { await page.mouse.move(a.x, a.y); return page.mouse.wheel(a.dx, a.dy); }
      const at = (k) => [{ x: Math.max(1, a.x + a.dx * k), y: Math.max(1, a.y + a.dy * k) }];
      await touch('touchStart', at(0));
      for (const k of [0.2, 0.5, 0.8, 1]) { await touch('touchMove', at(k)); await sleep(12); }
      return touch('touchEnd', []);
    },
  },
  type: { weight: 9, choose: (c) => ({ text: c.pick(TEXTS) }), run: (a) => page.keyboard.insertText(a.text) },
  key: { weight: 9, choose: (c) => ({ key: c.pick(KEYS) }), run: (a) => page.keyboard.press(a.key) },
  paste: {
    weight: 3, choose: (c) => ({ text: c.pick(TEXTS) }),
    run: (a) => inPage((t) => {
      const d = new DataTransfer();
      d.setData('text/plain', t);
      (document.activeElement || document.body).dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
    }, a.text),
  },
  compose: {
    weight: 7, choose: (c) => ({ text: c.pick(PROMPTS), send: c.chance() < 0.8 }),
    async run(a) {
      const ready = await inPage(() => {
        const i = document.getElementById('chat-input');
        if (!i || !i.getClientRects().length || i.closest('[inert]')) return false;
        const r = i.getBoundingClientRect();
        if (document.elementFromPoint(r.left + 5, r.top + 5) !== i) return false;
        i.focus();
        return true;
      });
      if (!ready) return MISS;
      await page.keyboard.insertText(a.text);
      return a.send ? page.keyboard.press('Enter') : null;
    },
  },
  back: {
    weight: 10, choose: () => ({}),
    async run() {
      return inPage(() => {
        // Not past the list: that leaves the app, as it should. When the app is
        // on its way back by itself, what counts is where that will end.
        if (Math.min(history.state ? history.state.hbDepth : 0, histGoing === null ? 99 : histGoing) < 1) return 'miss';
        window.__monkey.back = performance.now();
        return history.back();
      });
    },
  },
  backTwice: {
    weight: 2, choose: () => ({}),
    async run() {
      return inPage(() => {
        if (Math.min(history.state ? history.state.hbDepth : 0, histGoing === null ? 99 : histGoing) < 2) return 'miss';
        window.__monkey.back = performance.now();
        history.back();
        return new Promise((done) => { setTimeout(() => { if (history.state && history.state.hbDepth && (histGoing === null || histGoing > 0)) history.back(); done(); }, 30); });
      });
    },
  },
  resize: { weight: 4, choose: (c) => { const [width, height] = c.pick(SIZES); return { width, height }; }, run: (a) => page.setViewportSize(a) },
  switchTo: {
    weight: 6,
    async choose(c) { const w = c.from(await terminals(), nameOf); return w && { session: w.session, index: w.index }; },
    // Not awaited in the page: an administrator terminal asks for its passphrase first.
    run: (a) => inPage((x) => { pickWindow(x.session, x.index); }, a),
  },
  file: {
    weight: 12,
    async choose(c) { return (await inPage(() => currentSession !== null)) ? { folder: c.pick(FOLDERS), at: c.chance() } : null; },
    async run(a) {
      const names = await layers();
      const top = names[names.length - 1];
      if (top === 'session') { await inPage(() => openFiles()); await sleep(200); } else if (top !== 'files') return MISS;
      a.opened = await inPage(async ({ folder, at }) => {
        await loadFiles(folder);
        const rows = [...document.querySelectorAll('#files-list .file-row')].filter((r) => fbEntries[r.dataset.idx] && fbEntries[r.dataset.idx].type !== 'dir');
        if (!rows.length) return '';
        const row = rows[Math.floor(at * rows.length)];
        row.scrollIntoView();
        const name = `${fbPath}/${fbEntries[row.dataset.idx].name}`;
        row.click();
        return name;
      }, a);
      return null;
    },
  },
  changes: {
    weight: 1, choose: () => ({}),
    async run() {
      return inPage(() => {
        const b = document.getElementById('files-git');
        if (!backStack.length || backStack[backStack.length - 1].name !== 'files' || b.hidden) return 'miss';
        return b.click();
      });
    },
  },
  upload: {
    weight: 2, choose: (c) => ({ file: c.pick(['pic.png', 'names/\u{1f680} rocket.png', 'corrupt/noise.png', 'empty/empty.png', 'notes.md', 'v.svg']) }),
    async run(a) {
      if (await inPage(() => currentSession === null)) return MISS;
      return page.setInputFiles('#upload-input', path.join(files, a.file));
    },
  },

  // The New terminal sheet, filled in the way a person would.
  newTerminal: {
    weight: 3, choose: (c) => ({ chip: c.int(0, 1), admin: c.chance() < 0.25, tool: c.pick(['shell', 'shell', 'claude', 'fakerepl']), name: c.pick(['', `t${c.int(1, 99)}`, 'dup', '\u65e5\u672c']), go: c.chance() < 0.8 }),
    async run(a) {
      if ((await terminals()).length >= MOST_TERMINALS) return MISS;
      if (!(await inPage(() => !openDialogs.length && (createSession(), true)))) return MISS;
      await page.waitForSelector('#new-session-modal.open .ht-chip', { timeout: 1500 }).catch(() => {}); // no shells listed while offline
      return inPage(async (x) => {
        const sheet = document.getElementById('new-session-modal');
        const chip = sheet.querySelectorAll('.ht-chip')[x.chip];
        if (chip) chip.click();
        const admin = sheet.querySelector('.ht-admin input');
        if (admin && x.admin) admin.click();
        document.getElementById('new-session-name-input').value = x.name;
        const tool = sheet.querySelector(`[data-tool="${x.tool}"]`);
        if (x.go && tool) tool.click();
      }, a);
    },
  },
  passphrase: {
    weight: 4, choose: (c) => ({ text: c.pick([PASS, PASS, PASS, 'wrong', '']) }),
    async run(a) {
      if (!(await page.$('#admin-sheet.open input'))) return MISS;
      await page.fill('#admin-sheet input', a.text, { timeout: 1500 });
      return page.press('#admin-sheet input', 'Enter', { timeout: 1500 });
    },
  },
  lockAdmin: {
    weight: ENGINE === 'native' ? 0.7 : 0, choose: () => ({}),
    async run() { return offline ? MISS : inPage(() => fetch('/api/elevated/lock', { method: 'POST' }).then(() => {}, () => {})); },
  },
  openElsewhere: {
    weight: 2, choose: () => ({}),
    async run() {
      return inPage(() => {
        if (!backStack.length || backStack[backStack.length - 1].name !== 'session') return 'miss';
        openWindowSheet();
        const b = document.querySelector('#window-sheet.open #ht-window button');
        return b ? b.click() : 'miss';
      });
    },
  },
  continueTalk: {
    weight: 2, choose: (c) => ({ at: c.int(0, 1), go: c.chance() < 0.7 }),
    async run(a) {
      if ((await terminals()).length >= MOST_TERMINALS) return MISS;
      if (!(await inPage(() => !openDialogs.length && (createSession(), true)))) return MISS;
      await page.waitForSelector('#ht-resume:not([hidden])', { timeout: 1500 }).catch(() => {});
      return inPage(async (x) => {
        const b = document.getElementById('ht-resume');
        if (!b || b.hidden) return;
        b.click();
        const rows = document.querySelectorAll('#recent-sheet.open .ht-row');
        if (x.go && rows[x.at]) rows[x.at].click();
      }, a);
    },
  },

  // From outside this page.
  made: {
    weight: 3, choose: (c) => ({
      tool: c.pick(['shell', 'shell', 'claude', 'fakerepl', 'shell']), name: c.pick([`w${c.int(1, 99)}`, 'dup', 'dup', '\u65e5\u672c', 'a b c', '']),
      title: c.pick([undefined, undefined, 'T<b>x</b>', '\u{1f680}'.repeat(10), 'long '.repeat(40)]),
    }),
    async run(a) { return (await terminals()).length >= MOST_TERMINALS ? MISS : void await api(`/api/session/${S}`, json('POST', a)); },
  },
  renamed: {
    weight: 2,
    async choose(c) { const w = c.from((await terminals()).filter((x) => !x.admin), nameOf); return w && { session: w.session, index: w.index, title: c.pick(TEXTS), description: c.pick(TEXTS) }; },
    run: async (a) => void await api(`/api/window/${a.session}/${a.index}`, json('PATCH', { title: a.title, description: a.description })),
  },
  ended: {
    weight: 2,
    async choose(c) {
      const list = (await terminals()).filter((x) => !x.admin);
      const [s, i] = await inPage(() => [currentSession, currentIndex]);
      const w = (c.chance() < 0.6 && list.find((x) => x.session === s && x.index === i)) || c.from(list, nameOf);
      return w && { session: w.session, index: w.index, how: ENGINE === 'tmux' && c.chance() < 0.7 ? 'tmux' : 'api' };
    },
    async run(a) {
      if (a.how === 'tmux') spawnSync('tmux', ['kill-window', '-t', `${a.session}:${a.index}`], { env, stdio: 'ignore' });
      else await api(`/api/session/${a.session}/${a.index}`, { method: 'DELETE' });
    },
  },
  secondPage: {
    weight: 1.5, choose: () => ({}),
    async run() {
      if (offline) return MISS;
      if (second) { const p = second; second = null; return p.close(); }
      second = await context.newPage();
      watch(second, 'second page');
      await second.setViewportSize({ width: 900, height: 600 });
      await second.goto(base).catch(() => {});
      // A page in the background draws nothing, so its animations never end.
      return page.bringToFront();
    },
  },
  // The same terminals changed from a second page of the same app.
  onSecondPage: {
    weight: 4,
    async choose(c) {
      if (!second) return null;
      const w = c.from((await terminals()).filter((x) => !x.admin), nameOf);
      return w && { does: c.pick(['open', 'type', 'type', 'rename', 'close']), session: w.session, index: w.index, text: c.pick(TEXTS) };
    },
    async run(a) {
      if (!second || offline) return MISS;
      if (a.does === 'type') { await second.keyboard.insertText(a.text); return second.keyboard.press('Enter'); }
      return second.evaluate(({ does, session, index, text }) => {
        if (typeof backStack === 'undefined') return 'miss'; // it is on the offline page
        if (does === 'open') { pickWindow(session, index); return null; }
        if (openDialogs.length) return 'miss';
        if (does === 'close') { killWindow(session, index); const yes = document.querySelector('#confirm-modal.open [data-confirm="yes"]'); return yes ? yes.click() : 'miss'; }
        openWindowSheet(session, index);
        if (!document.querySelector('#window-sheet.open')) return 'miss';
        document.getElementById('ws-title').value = text;
        return document.querySelector('#window-sheet [data-ws="save"]').click();
      }, a);
    },
  },

  // The world around it.
  offline: {
    weight: 1, choose: (c) => ({ ms: c.pick([300, 1000, 1500]) }),
    async run(a) { offline = true; await context.setOffline(true); await sleep(a.ms); },
  },
  online: { weight: 3, choose: () => ({}), async run() { return offline ? online() : MISS; } },
  restart: {
    weight: 0.7, choose: (c) => ({ signal: c.pick(['SIGKILL', 'SIGTERM']), ms: c.pick([0, 800, 3000]) }),
    async run(a) { await stopServer(a.signal); await sleep(a.ms); await startServer(); shakyUntil = Date.now() + 9000; },
  },
  reload: {
    weight: 1, choose: () => ({}),
    async run() {
      if (offline) return MISS;
      return void await page.reload({ waitUntil: 'load', timeout: 8000 }).catch((e) => violation('reload', e.message));
    },
  },
  hide: {
    weight: 1, choose: (c) => ({ ms: c.pick([200, 2500]) }),
    async run(a) {
      await inPage(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await sleep(a.ms);
      await inPage(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); });
    },
  },
};
const ORDER = Object.entries(ACTIONS);
const TOTAL = ORDER.reduce((n, [, x]) => n + x.weight, 0);
function chooseAction(c) {
  let at = c.chance() * TOTAL;
  for (const [name, x] of ORDER) { at -= x.weight; if (at < 0) return name; }
  return 'tap';
}

// ---- what must hold ------------------------------------------------------------------

// Runs in every page before the app: counts its timers, and notes a layer that
// history closes right after it opened although nobody went back.
function watchApp() {
  const m = window.__monkey = { timers: new Map(), closedItself: [], back: -1e9, landed: 0 };
  // Every move through history, told to the test at once: after a move too many
  // the page that made it is gone.
  const moved = (what) => console.debug(`[history] ${Math.round(performance.now())} ${what}`);
  window.addEventListener('popstate', (e) => { m.landed++; moved(`landed on ${JSON.stringify(e.state)} of ${history.length}`); }, true);
  for (const name of ['back', 'go', 'pushState', 'replaceState']) {
    const real = history[name].bind(history);
    history[name] = (...a) => { moved(`${name}(${a.map((x) => JSON.stringify(x)).join(', ')})`); return real(...a); };
  }
  if (window.navigation) {
    const real = navigation.traverseTo.bind(navigation);
    navigation.traverseTo = (key) => { moved(`traverseTo ${navigation.entries().findIndex((e) => e.key === key) - navigation.currentEntry.index}`); return real(key); };
  }
  const set = window.setInterval;
  const clear = window.clearInterval;
  window.setInterval = (f, ms, ...rest) => { const id = set(f, ms, ...rest); m.timers.set(id, ms); return id; };
  window.clearInterval = (id) => { m.timers.delete(id); clear(id); };
  document.addEventListener('DOMContentLoaded', () => {
    if (typeof window.pushOverlay !== 'function') return; // the offline page
    const real = window.pushOverlay;
    window.pushOverlay = (name, close) => {
      const opened = performance.now();
      real(name, () => {
        const now = performance.now();
        // Closed by a switch or a button is fine; only history counts here.
        if (window.event && window.event.type === 'popstate' && now - opened < 400 && now - m.back > 700) m.closedItself.push(`${name}, ${Math.round(now - opened)} ms after it opened`);
        return close();
      });
    };
  });
}

// In the page: everything wrong that can be seen in one look, and what the
// checks below compare with the server.
const look = () => {
  if (typeof backStack === 'undefined' || typeof nativeTerm === 'undefined') return { left: `${location.href} "${document.title}"` };
  const wrong = [];
  const say = (kind, text) => wrong.push([kind, text]);
  const stack = backStack.map((e) => e.name);
  const narrow = innerWidth < 900;
  const cut = (e) => `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}${e.className && typeof e.className === 'string' ? `.${e.className.split(' ').join('.')}` : ''}`;

  // Everything that covers the app or can be gone back from, found by how it
  // looks, against the back stack, which has to know all of it. A layer is
  // called after its element: "answer-sheet" is answer-sheet, answersheet or answer.
  const calls = (id) => { const bare = id.replace(/^fb-/, ''); return [id, bare, bare.replace(/-/g, ''), bare.replace(/-(sheet|modal|drawer|view|overlay|menu)$/, '').replace(/-/g, '')]; };
  const open = [...document.querySelectorAll('.view.active:not(#list-view), .sheet.open, .fb-overlay:not([hidden]), .scroll-menu:not([hidden])')]
    .map((el) => ({ el, names: calls(el.id) }));
  if (document.body.classList.contains('drawer-open') && narrow && currentSession !== null) open.push({ el: document.getElementById('list-view'), names: ['drawer'] });
  for (const o of open) if (!o.names.some((n) => stack.includes(n))) say('layer', `${o.el.id} is open but the back stack is [${stack}]`);
  const elementOf = (name) => (open.find((o) => o.names.includes(name)) || {}).el;
  for (const n of stack) if (!elementOf(n)) say('layer', `the back stack [${stack}] has ${n}, which is not open`);
  if (new Set(stack).size !== stack.length) say('layer', `twice on the back stack: [${stack}]`);

  const depth = (history.state && history.state.hbDepth) || 0;
  if (depth !== stack.length) say('history', `${depth} entries for [${stack}]`);
  const q = new URLSearchParams(location.search);
  const address = q.has('s') ? `${q.get('s')}:${q.get('i')}` : '';
  const shown = currentSession !== null ? `${currentSession}:${currentIndex}` : '';
  if (address !== shown) say('address', `the address names "${address}", open is "${shown}"`);

  const seen = (e) => e.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });

  // Dialogs: one record each, and only the innermost can be reached.
  const dialogs = [...document.querySelectorAll('.sheet.open')];
  if (openDialogs.length !== dialogs.length || dialogs.some((d) => !openDialogs.some((r) => r.overlay === d))) say('dialogs', `recorded [${openDialogs.map((d) => d.overlay.id)}], open [${dialogs.map((d) => d.id)}]`);
  if (!dialogs.length) {
    const stuck = [...document.querySelectorAll('[inert]')];
    if (stuck.length) say('inert', `nothing is open, still inert: ${stuck.slice(0, 6).map(cut)}`);
  } else if (openDialogs.length) {
    const top = openDialogs[openDialogs.length - 1].overlay;
    if (top.closest('[inert]')) say('inert', `${top.id} is open on top and inert`);
    const live = [...document.querySelectorAll('button,input,textarea,select,a[href]')].filter((e) => !top.contains(e) && !e.closest('[inert]') && seen(e));
    if (live.length) say('inert', `behind ${top.id} these still work: ${live.slice(0, 6).map(cut)}`);
  }

  const on = (id) => document.getElementById(id).classList.contains('active');
  if (on('session-view') === on('list-view')) say('views', `session ${on('session-view')}, list ${on('list-view')}`);
  if (on('session-view') !== (currentSession !== null)) say('views', `session view ${on('session-view')}, open terminal "${shown}"`);
  // These show something of the terminal that is open.
  if (currentSession === null) for (const o of open) if (o.el.matches('.view, .fb-overlay, #settings-drawer, #grab-send-modal, #path-actions-modal')) say('orphan', `${o.el.id} is open without a terminal; [${stack}]`);
  const app = window.__monkey;
  if (app.closedItself.length) say('closed-itself', app.closedItself.splice(0).join('; '));
  if (window.__xss) say('xss', 'a name became markup');

  const root = document.scrollingElement;
  if (root.scrollWidth > innerWidth + 1) say('spill', `the page is ${root.scrollWidth} wide in ${innerWidth}`);
  if (root.scrollTop || document.body.scrollTop) say('scrolled', `the page itself scrolled ${root.scrollTop}/${document.body.scrollTop}`);
  for (const e of document.querySelectorAll('button,h1,h2,h3,p,span,label,input,textarea,select,dd,dt')) {
    const r = e.getBoundingClientRect();
    if (!r.width || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
    if (r.right <= innerWidth + 2 && r.left >= -2) continue;
    // Cut off or scrolled by a box around it, or on its way in: not a spill.
    let held = false;
    for (let a = e.parentElement; a && a !== document.body && !held; a = a.parentElement) {
      const s = getComputedStyle(a);
      held = s.overflowX !== 'visible' || s.transform !== 'none';
    }
    if (!held && seen(e)) say('spill', `${cut(e)} "${(e.textContent || '').slice(0, 30)}" at ${Math.round(r.left)}..${Math.round(r.right)} of ${innerWidth}`);
  }

  // Every button of the layer on top can be reached. Notices and the "turn
  // your phone" page are allowed to lie over it.
  const top = stack.length ? elementOf(stack[stack.length - 1]) : document.getElementById('list-view');
  if (top) {
    for (const e of top.querySelectorAll('button,select')) {
      const r = e.getBoundingClientRect();
      if (r.width < 8 || r.height < 8 || !seen(e) || getComputedStyle(e).pointerEvents === 'none') continue;
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
      const hit = document.elementFromPoint(x, y);
      if (hit && !top.contains(hit) && !hit.closest('#toast-container,.need-banner,.rotate-prompt')) say('covered', `${top.id}: ${cut(e)} is under ${cut(hit)}`);
    }
  }

  const words = [...document.querySelectorAll('.toast,#session-name,#session-sub,.window-title,.error-state,.sheet.open,.need-banner:not([hidden]),.fb-overlay:not([hidden]) .fb-overlay-name')]
    .map((e) => e.textContent).find((t) => /undefined|\[object|NaN|\bnull\b/.test(t));
  if (words) say('bad-words', words.replace(/\s+/g, ' ').slice(0, 300));

  const lists = [...app.timers.values()].filter((ms) => ms === 3000).length;
  if (lists !== 1) say('polls', `${lists} timers ask for the list`);

  const t = nativeTerm.term;
  const lines = [];
  if (t) { const b = t.buffer.active; for (let y = 0; y < t.rows; y++) { const l = b.getLine(b.baseY + y); if (l) lines.push(l.translateToString(true)); } }
  return {
    wrong, stack, session: currentSession, index: currentIndex, screen: lines.join('\n'), socket: nativeTerm.ws ? nativeTerm.ws.readyState : -1,
    name: document.getElementById('session-name').textContent, loading: !document.getElementById('terminal-loading').hidden,
    conn: document.getElementById('chat-view').dataset.conn, queued: nativeTerm.queue.length,
  };
};

// Wrong for longer than it may take to come right: { since } per question.
const since = {};
function lasts(what, bad, ms) {
  if (!bad) { since[what] = 0; return false; }
  since[what] = since[what] || Date.now();
  return Date.now() - since[what] > ms;
}

async function startAgain() {
  if (offline) await online();
  await page.goto(base, { timeout: 8000 }).catch(() => {});
  actions.push({ do: '(start again)' });
}

async function check() {
  const began = Date.now();
  let s = null;
  // Animations and history take a moment: only what stays wrong counts.
  for (;;) {
    try {
      s = await Promise.race([page.evaluate(look), sleep(5000).then(() => { throw new Error('the page hangs (5 s)'); })]);
    } catch (e) {
      if (/navigation|destroyed/.test(e.message) && Date.now() - began < 6000) { await sleep(300); continue; }
      violation(/hangs/.test(e.message) ? 'hang' : 'look', e.message);
      if (/hangs|closed|crash/i.test(e.message)) fatal = true;
      return;
    }
    if ((!s.left && !s.wrong.length) || Date.now() - began > 1300) break;
    await sleep(120);
  }
  const fine = networkFine() && Date.now() - serverSince > 9000;

  // Somewhere else than the app. Without a server that is the offline page;
  // with one, its Retry has to bring the app back.
  if (s.left) {
    if (!networkFine()) return;
    await page.locator('button:has-text("Retry")').click({ timeout: 1500 }).catch(() => {});
    const back = await page.waitForFunction(() => typeof backStack !== 'undefined', null, { timeout: 6000 }).catch(() => null);
    if (!back) { violation('left-the-app', `${s.left}; moves through history:\n    ${moves.slice(-14).join('\n    ')}`); await startAgain(); }
    return;
  }
  for (const [kind, text] of s.wrong) violation(kind, text);
  if (s.wrong.some(([kind]) => ['layer', 'history', 'dialogs', 'inert', 'views', 'orphan'].includes(kind))) { await startAgain(); return; }

  if (s.session === null || !fine) { for (const k of ['socket', 'screen', 'title', 'gone']) since[k] = 0; return; }
  const list = await terminals();
  const me = list.find((w) => w.session === s.session && w.index === s.index);
  // An empty answer can be an engine that is away for a moment; the app waits
  // for a third one before it believes it.
  if (lasts('gone', !me, list.length ? 6500 : 13000)) violation('gone', `${s.session}:${s.index} is still open long after it ended; socket ${s.socket}, ${s.conn}, ${s.queued} queued, "${s.name}"`);
  if (!me) { since.socket = since.screen = since.title = 0; return; }
  const locked = me.locked || s.stack.includes('admin-sheet');
  if (lasts('socket', s.socket !== 1 && !locked, 9500)) violation('socket', `${s.session}:${s.index} exists, socket ${s.socket}, loading ${s.loading}, ${s.conn}`);
  const called = me.title || me.topic || me.name;
  if (lasts('title', s.name !== called && !!called, 7500)) violation('title', `the header says ${j(s.name.slice(0, 60))}, it is called ${j(called.slice(0, 60))}`);
  if (s.socket !== 1 || me.admin) { since.screen = 0; return; }
  const real = await fetch(`${base}/api/capture/${s.session}/${s.index}`).then((r) => (r.ok ? r.text() : null), () => null);
  const flat = (t) => t.replace(/\s+/g, '');
  const pieces = (real && flat(real).match(/.{8}/g)) || [];
  const onScreen = flat(s.screen);
  const same = pieces.filter((x) => onScreen.includes(x)).length;
  if (lasts('screen', pieces.length > 3 && same / pieces.length < 0.3, 6000)) violation('screen', `${s.session}:${s.index} shows ${j(s.screen.trim().slice(-200))}, the terminal has ${j(real.trim().slice(-200))}`);
}

function watch(p, who) {
  p.on('pageerror', (e) => violation('script-error', `${who}: ${e.message} ${String(e.stack || '').split('\n').slice(1, 4).join(' < ')}`));
  p.on('console', (m) => {
    const text = m.text();
    if (p === page && text.startsWith('[history]')) { moves.push(text.slice(10)); if (moves.length > 30) moves.shift(); return; }
    if (m.type() !== 'error') return;
    const network = /Failed to load resource|ERR_|WebSocket connection|NetworkError|Failed to fetch|session open failed|(action|chord|macro) .*failed/.test(text);
    // The monkey took the network away itself. A 4xx is an answer (a file that
    // is gone, too large, not allowed), which the browser logs by itself.
    if (network && (!networkFine() || / 4\d\d /.test(text))) return;
    violation('console', `${who}: ${text.slice(0, 300)} (${(m.location().url || '').replace(base, '')})`);
  });
  p.on('response', (r) => {
    // 400: the page asked for something that makes no sense to the server.
    if (r.status() < 500 && r.status() !== 400) return;
    // (A folder typed into the New terminal sheet need not exist.)
    if (r.status() === 400 && /\/api\/dirs\?/.test(r.url())) return;
    r.text().catch(() => '').then((b) => violation('refused', `${who}: ${r.request().method()} ${r.url().replace(base, '')} ${r.status()} ${b.slice(0, 150)}`));
  });
  p.on('dialog', (d) => { violation('native-dialog', d.message()); d.dismiss().catch(() => {}); });
  p.on('crash', () => { violation('crash', who); fatal = true; });
}

// ---- a run ---------------------------------------------------------------------------

function kept(list, keep) {
  if (!keep) return list;
  const want = new Set(String(keep).split(',').flatMap((x) => { const [a, b] = x.split('-').map(Number); return b === undefined ? [a] : Array.from({ length: b - a + 1 }, (_, i) => a + i); }));
  return list.filter((_, i) => want.has(i));
}

async function act(a) {
  const { do: name, wait: _, ...rest } = a;
  let timer;
  try {
    const late = new Promise((_r, no) => { timer = setTimeout(() => no(new Error('did not finish in 15 s')), 15000); });
    const r = await Promise.race([ACTIONS[name].run(rest), late]);
    if (rest.opened) a.opened = rest.opened;
    return r !== MISS;
  } catch (e) {
    // A reload or a tap on Retry takes the page away under an action; so does
    // the offline page, which has none of the app's functions.
    if (!/navigation|destroyed|is not defined/.test(e.message)) violation('action', `${name}: ${e.message.slice(0, 300)}`);
    return true;
  } finally { clearTimeout(timer); }
}

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const began = Date.now();
  makeMachine();
  port = Number(args.port) || await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => r(n)); }); });
  base = `http://127.0.0.1:${port}`;
  if (ENGINE === 'native') await startAdmin();
  await startServer();
  // A new engine may start with a terminal of its own.
  for (const w of await terminals()) await api(`/api/session/${w.session}/${w.index}`, { method: 'DELETE' });
  for (const [name, tool] of [['one', 'shell'], ['two', 'shell'], ['agent', 'claude'], ['repl', 'fakerepl']]) await api(`/api/session/${S}`, json('POST', { tool, name }));

  browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--disable-component-update'], handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  context = await browser.newContext(PHONE ? { ...devices['iPhone 14 Pro'], defaultBrowserType: undefined } : { viewport: { width: 1440, height: 900 } });
  await context.addInitScript(watchApp);
  page = await context.newPage();
  watch(page, 'page');
  // "Open in a new tab" and the like: not the app, and they pile up.
  page.on('popup', (p) => p.close().catch(() => {}));
  cdp = await context.newCDPSession(page);
  await page.goto(base);
  await sleep(900);

  const plan = replay;
  const steps = plan ? plan.length : STEPS;
  for (step = 0; step < steps && !fatal && Date.now() - began < SECS * 1000; step++) {
    let a;
    if (plan) { a = { ...plan[step] }; if (!ACTIONS[a.do]) continue; } else {
      const c = new Choices(step);
      const name = chooseAction(c);
      const wait = c.pick([20, 60, 150, 400]);
      const rest = await Promise.resolve().then(() => ACTIONS[name].choose(c)).catch(() => null); // mid-navigation
      if (!rest) { await check(); continue; }
      a = { do: name, ...rest, wait };
    }
    // Logged before it runs, so a hang or a crash is in the file too.
    actions.push(a);
    saveActions();
    if (args.verbose) console.log(step, j(a).slice(0, 160));
    if (!(await act(a))) { actions.splice(actions.indexOf(a), 1); continue; }
    await sleep(a.wait);
    await check();
  }

  if (!fatal) await comeHome();
  // The server says nothing alarming unless something is.
  const bad = fs.readFileSync(serverLog(), 'utf8').split('\n').filter((l) => /error|exception|unhandled|warn|^\s+at /i.test(l));
  if (bad.length) violation('server-log', [...new Set(bad)].slice(0, 12).join('\n'));
  saveActions();
  fs.writeFileSync(path.join(OUT, 'violations.json'), j([...found.values()], null, 1));
  console.log(`${TAG}: ${step} steps, ${actions.length} actions, ${found.size} violations, ${Math.round((Date.now() - began) / 1000)} s`);
  if (found.size) console.log(`  node e2e/monkey.js --engine=${ENGINE} --profile=${PROFILE} --replay=${path.join(OUT, 'actions.json')} --out=/some/other/folder`);
}

// After all that, Back leads to the list, one press per layer, and the list is
// the server's.
async function comeHome() {
  actions.push({ do: '(come home)' });
  if (offline) await online();
  await sleep(4200);
  await check();
  const now = () => page.evaluate(() => ({ depth: (history.state && history.state.hbDepth) || 0, landed: window.__monkey.landed, entries: history.length, app: [histDepth, histGoing], open: backStack.map((e) => e.name).join(' '), at: location.pathname + location.search })).catch((e) => ({ depth: 0, error: e.message.slice(0, 120) }));
  let presses = 0;
  for (let at = await now(); at.depth; at = await now()) {
    if (presses++ > 40) { violation('stuck', `40 times Back and still ${at.open}`); break; }
    actions.push({ do: '(back)', ...at });
    await page.evaluate(() => { window.__monkey.back = performance.now(); history.back(); });
    // One press for each step that has landed: on a busy machine the next one
    // would otherwise go back once too often, and out of the app.
    await page.waitForFunction((was) => window.__monkey.landed > was, at.landed, { timeout: 5000 })
      .catch((e) => violation('stuck', `Back did nothing at ${j(at)}: ${e.message.slice(0, 100)}`));
    await sleep(200);
  }
  await sleep(3600);
  await check();
  const still = await page.evaluate(() => currentSession).catch((e) => e.message);
  if (still !== null) violation('stuck', `not on the list after going back: ${still}`);
  // The page asks every 3 s, and a terminal can end in between: the two have
  // to agree within two of its questions, not at any one moment.
  let rows = null;
  let real = null;
  for (const until = Date.now() + 7000; ; await sleep(500)) {
    real = (await terminals()).map(nameOf).sort();
    // A collapsed section has no rows: open them all.
    rows = await page.evaluate(() => {
      for (const b of document.querySelectorAll('.list-group-btn[aria-expanded="false"]')) b.click();
      return [...document.querySelectorAll('#window-list .swipe-container')].map((x) => `${x.dataset.session}:${x.dataset.index}`).sort();
    }).catch(() => null);
    if (j(rows) === j(real) || Date.now() > until) break;
  }
  if (j(rows) !== j(real)) {
    const poll = await page.evaluate(() => ({ asked: listSeq, shown: listShown, waiting: listBusy && Date.now() - listBusy, down: listDown, hidden: document.hidden })).catch((e) => e.message);
    violation('list', `the page has ${j(rows)}, the server ${j(real)}; its polling: ${j(poll)}`);
  }
}

function cleanUp() {
  cleaning = cleaning || (async () => {
    if (browser) await Promise.race([browser.close().catch(() => {}), sleep(5000)]);
    await stopServer('SIGTERM');
    if (ENGINE === 'tmux') endTmux(env);
    else spawnSync(process.execPath, [path.join(ROOT, 'bin', 'hearth'), `--ns=${NS}`, `--state-dir=${env.HEARTHD_STATE_DIR}`, 'shutdown'], { env, timeout: 10000, stdio: 'ignore' });
    if (adminDaemon) adminDaemon.kill();
    await sleep(300);
    fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (!found.size && !args.out) fs.rmSync(OUT, { recursive: true, force: true });
  })();
  return cleaning;
}
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(signal, () => { fatal = true; cleanUp().finally(() => process.exit(code)); });
}

let replay = null;
if (args.replay) replay = kept(JSON.parse(fs.readFileSync(args.replay, 'utf8')), args.keep);
let code = 0;
main().then(() => { code = found.size ? 1 : 0; }, (e) => { if (!cleaning) console.error(e); code = 2; }).finally(async () => {
  const signalled = !!cleaning;
  await cleanUp();
  if (!signalled) process.exit(code);
});
