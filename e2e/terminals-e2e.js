#!/usr/bin/env node
// Browser checks of starting terminals and moving between devices
// (public/terminals.js): choosing a shell, administrator terminals and their
// passphrase, continuing a Claude conversation, and the "Open somewhere else"
// sheet. Self-contained: its own server, engine and records in a temp folder.
//
//   node e2e/terminals-e2e.js [--engine=native|tmux] [--only=name] [--shots=DIR]

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { chromium, devices } = require('playwright');
const { hashPassphrase } = require('../lib/hearthd/guard');
const { adminPaths } = require('../lib/hearthd/admin');
const { endTmux } = require('../scripts/lib/end-tmux');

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
  ...process.env, HEARTHBAY_ENGINE: ENGINE, HEARTHBAY_HOST: '127.0.0.1', HEARTHBAY_HEARTHD_NS: NS, HEARTHBAY_TMUX_MIRROR: '0',
  HEARTHD_STATE_DIR: path.join(DIR, 'state'), TMUX_TMPDIR: DIR, UPLOAD_DIR: path.join(DIR, 'up'), PUSH_ENABLED: '0',
  HEARTHBAY_AGENT_SESSIONS_DIR: path.join(DIR, 'rec'), HEARTHBAY_SESSION_CWD: DIR, HEARTHBAY_ADMIN_DIR: path.join(DIR, 'admin'),
  CLAUDE_CONFIG_DIR: path.join(DIR, 'claude'), HOME: DIR, USERPROFILE: DIR, HEARTHBAY_PUBLIC_URL: 'https://workstation.example.ts.net',
  // Stands in for the agent: prints how it was started.
  PATH: `${path.join(DIR, 'bin')}${path.delimiter}${process.env.PATH}`,
  // On Windows the daemon is normally started outside this process's environment.
  HEARTHD_SPAWN: 'detached',
  HEARTHBAY_SHELLS: JSON.stringify({ plain: { label: 'Plain sh', cmd: WIN ? 'cmd.exe' : '/bin/sh' } }), SHELL: '/bin/bash',
};
for (const k of ['TMUX', 'TMUX_PANE', 'HEARTH_WINDOW', 'HEARTHD_NS']) delete env[k];

const kids = [];
const start = (a, extra) => { const p = spawn(process.execPath, a, { cwd: ROOT, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] }); p.log = ''; for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { p.log += d; }); kids.push(p); return p; };
async function until(fn, ms = 10000) { const end = Date.now() + ms; for (;;) { let v; try { v = await fn(); } catch (_) { v = null; } if (v || Date.now() > end) return v; await sleep(80); } }

async function setup() {
  fs.mkdirSync(path.join(DIR, 'bin')); fs.mkdirSync(project);
  fs.writeFileSync(path.join(DIR, 'bin', 'claude'), '#!/bin/sh\necho "CLAUDE-ARGS:$*" in "$PWD"\nsleep 600\n', { mode: 0o755 });
  if (WIN) fs.writeFileSync(path.join(DIR, 'bin', 'claude.cmd'), '@echo CLAUDE-ARGS:%* in "%CD%"\r\n@ping -n 600 127.0.0.1 >nul\r\n');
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
  start([path.join(ROOT, 'lib', 'hearthd', 'hearthd.js'), `--ns=${p.ns}`, `--state-dir=${p.stateDir}`, `--guard=${p.passphrase}`, `--parent-pid=${process.pid}`]);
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

async function main() {
  const p = await setup();
  ok(await until(() => fs.existsSync(p.token)), `the administrator hearthd did not start: ${kids[0].log}`);
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => r(n)); }); });
  const srv = start([path.join(ROOT, 'server.js')], { HEARTHBAY_PORT: String(port) });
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
          ['admin-sheet', '.ht-input', 'button[type="submit"]', () => { HearthTerminals.unlock(); }],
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

  // One Hearthbay didn't start: no hook tells its session, and nothing is sent.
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

  await check('no script errors', async () => eq(errors, []));
  await browser.close();
}

main().catch((e) => { console.error(e); results.push(false); }).finally(async () => {
  if (ENGINE === 'tmux') endTmux(env);
  else spawnSync(process.execPath, [path.join(ROOT, 'bin', 'hearth'), `--ns=${NS}`, `--state-dir=${env.HEARTHD_STATE_DIR}`, 'shutdown'], { env, timeout: 10000 });
  for (const k of kids) k.kill();
  await sleep(500);
  await fs.promises.rm(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const bad = results.filter((x) => !x).length;
  console.log(`${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
});
