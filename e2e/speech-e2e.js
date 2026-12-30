#!/usr/bin/env node
// Browser checks of speaking a message (public/speech.js): the microphone
// button on an emulated phone, with Chromium's stand-in for a microphone, and
// its part of Settings. The speech model is a stand-in as well
// (scripts/lib/speech-standin.js); --speech-dir=DIR takes a real one, as
// Uptelier keeps it in ~/.uptelier/speech.
//
//   node e2e/speech-e2e.js [--engine=native|tmux] [--shots=DIR] [--speech-dir=DIR]

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { chromium, devices } = require('playwright');
const { endTmux } = require('../scripts/lib/end-tmux');
const { API } = require('../scripts/lib/speech-standin');
const { settingsDir } = require('../lib/claude-transcript');
const { ENGINE: SPEECH, MODELS } = require('../lib/speech-models');

const ROOT = path.resolve(__dirname, '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v === undefined ? true : v]; }));
const ENGINE = args.engine || 'native';
const REAL = args['speech-dir'];
const DIR = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-sp-')));
const S = 'claude-hub';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000) { const end = Date.now() + ms; for (;;) { let v; try { v = await fn(); } catch (_) { v = null; } if (v || Date.now() > end) return v; await sleep(80); } }
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => r(n)); }); });

const env = {
  ...process.env, UPTELIER_ENGINE: ENGINE, UPTELIER_HOST: '127.0.0.1', UPTELIER_UPTELD_NS: `sp-${process.pid}`, UPTELIER_TMUX_MIRROR: '0',
  UPTELD_STATE_DIR: path.join(DIR, 'state'), TMUX_TMPDIR: DIR, UPLOAD_DIR: path.join(DIR, 'up'), PUSH_ENABLED: '0', UPTELIER_USAGE: '0',
  UPTELIER_AGENT_SESSIONS_DIR: path.join(DIR, 'hb', 'agent-sessions'), UPTELIER_SESSION_CWD: ROOT, UPTELIER_CHAT_TRANSCRIPT: '0',
  HOME: DIR, USERPROFILE: DIR, UPTELD_SPAWN: 'detached', SHELL: '/bin/bash',
};
for (const k of ['TMUX', 'TMUX_PANE', 'UPTEL_WINDOW', 'HEARTH_WINDOW', 'UPTELD_NS', 'HEARTHD_NS', 'UPTELIER_SPEECH']) delete env[k];

// What an install leaves behind, with the stand-in in it. Not the first model:
// that one is there to be downloaded.
const speechDir = path.join(settingsDir(env), 'speech');
const small = MODELS.find((m) => m.id === 'moonshine-base');
function putModel(m, kind) {
  const at = path.join(speechDir, 'models', `${m.id}-${m.rev.slice(0, 7)}`);
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, path.basename(m.config.tokens)), kind);
}
function putStandIn() {
  if (REAL) { fs.cpSync(REAL, speechDir, { recursive: true }); return; }
  const api = path.join(speechDir, `engine-${SPEECH.version}`, 'node_modules', SPEECH.api.name);
  fs.mkdirSync(api, { recursive: true });
  fs.writeFileSync(path.join(api, 'index.js'), API);
  putModel(small, 'good');
  fs.writeFileSync(path.join(speechDir, 'settings.json'), JSON.stringify({ model: small.id }));
}
// Two seconds of a tone, a second of nothing, for the browser's microphone.
function soundFile() {
  if (REAL) return path.join(REAL, `engine-${SPEECH.version}`, 'sample.wav');
  const rate = 48000, n = rate * 3, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < rate * 2; i++) b.writeInt16LE(Math.round(9000 * Math.sin(i / 20)), 44 + i * 2);
  const f = path.join(DIR, 'mic.wav');
  fs.writeFileSync(f, b);
  return f;
}

let page;
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`PASS ${name}`); } catch (e) {
    results.push(false); console.log(`FAIL ${name}\n     ${String(e.stack || e).split('\n').slice(0, 6).join('\n     ')}`);
    if (args.shots) await page.screenshot({ path: path.join(args.shots, `fail-${results.length}.png`) }).catch(() => {});
  }
}
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || 'not equal'}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
const ok = (v, m) => { if (!v) throw new Error(m || 'expected something truthy'); };
const shot = async (name) => { if (args.shots) { await sleep(300); await page.screenshot({ path: path.join(args.shots, `${name}.png`) }); } };

(async () => {
  putStandIn();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...env, UPTELIER_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; for (const s of [srv.stdout, srv.stderr]) s.on('data', (d) => { log += d; });
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${soundFile()}`] });
  const errors = [];
  try {
    ok(await until(() => fetch(`${base}/api/speech/ready`).then((r) => r.ok), 15000), `the server did not start: ${log}`);
    const post = (url, body) => fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    const wins = [];
    for (const what of [`exec ${JSON.stringify(process.execPath)} e2e/fake-agent.js`, `exec ${JSON.stringify(process.execPath)} e2e/fake-agent.js`, null]) {
      const w = await post(`/api/session/${S}`, { tool: 'shell', cwd: ROOT });
      ok(Number.isInteger(w.index), JSON.stringify(w));
      await until(async () => (await (await fetch(`${base}/api/capture/${S}/${w.index}`)).text()).trim());
      if (what) await post(`/api/paste/${S}/${w.index}`, { text: what, submit: true });
      wins.push(w.index);
    }
    const ctx = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined });
    page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(() => { if (window === top) localStorage.setItem('uptelier:open-last', '0'); });
    const open = async (index, target) => {
      await page.goto(`${base}/?s=${S}&i=${index}`);
      await page.waitForSelector('#chat-view:not([hidden])', { timeout: 15000 });
      ok(await until(() => page.evaluate((t) => { syncTarget(); return chat.target && chat.target.kind === t; }, target), 10000), `never a target of kind ${target}`);
    };
    const val = () => page.inputValue('#chat-input');
    const stage = () => page.evaluate(() => { const r = document.getElementById('chat-rec'); return r.hidden ? '' : r.dataset.stage; });
    const mic = () => page.tap('#chat-mic');
    const speak = async (ms = 1500) => { await mic(); ok(await until(async () => (await stage()) === 'recording'), `not recording: ${await stage()}`); await sleep(ms); };
    const done = async () => { await page.tap('#chat-rec-done'); ok(await until(async () => (await stage()) === '', 60000), 'never written'); };
    const HEARD = REAL ? /ask not/i : /^hello country \d\.\d$/;

    await check('the microphone is there for an agent, not for a shell', async () => {
      await open(wins[2], 'shell');
      await sleep(300);
      ok(!await page.isVisible('#chat-mic'), 'shown for a shell');
      await open(wins[0], 'agent');
      ok(await until(() => page.isVisible('#chat-mic')), 'not shown for an agent');
      await shot('1-mic');
    });
    await check('what is said comes into the message field, and is not sent', async () => {
      await speak(1500);
      await shot('2-recording');
      const level = await until(() => page.evaluate(() => +document.getElementById('chat-rec').style.getPropertyValue('--level') > 0.3));
      if (!REAL) ok(level, 'the level does not move');
      await done();
      const t = await val();
      ok(HEARD.test(t), t);
      if (!REAL) { const s = +/[\d.]+$/.exec(t)[0]; ok(s > 1.2 && s < 4, `heard ${s} s of about 2`); }
      await sleep(500);
      eq(await val(), t, 'gone from the field');
      ok(!await page.evaluate((x) => { const b = nativeTerm.term.buffer.active; let all = ''; for (let y = 0; y < b.length; y++) all += b.getLine(y).translateToString(true); return /Working/.test(all) && all.includes(x); }, t), 'it was sent');
      await shot('3-written');
    });
    await check('it goes in where the cursor is, with spaces around it', async () => {
      await page.fill('#chat-input', 'before after');
      await page.evaluate(() => document.getElementById('chat-input').setSelectionRange(6, 6));
      await speak(800); await done();
      const t = await val();
      ok(/^before \S.* after$/.test(t) && !/ {2}/.test(t), JSON.stringify(t));
      await page.fill('#chat-input', '');
    });
    await check('Cancel writes nothing and lets the microphone go', async () => {
      await page.evaluate(() => { const m = navigator.mediaDevices, g = m.getUserMedia.bind(m); window.taken = []; m.getUserMedia = async (c) => { const s = await g(c); taken.push(...s.getTracks()); return s; }; });
      await speak(500);
      await page.tap('#chat-rec-cancel');
      eq(await stage(), '');
      await sleep(600);
      eq(await val(), '');
      eq(await page.evaluate(() => taken.map((t) => t.readyState)), ['ended']);
      ok(await page.isVisible('#chat-mic'));
    });
    await check('another terminal opened while speaking: the text waits in the one it was for', async () => {
      await speak(1000);
      await page.evaluate(([s, i]) => openSession(s, i, 'other'), [S, wins[1]]);
      ok(await until(() => page.evaluate((i) => currentIndex === i && chat.windowKey && chat.target && chat.target.kind === 'agent', wins[1])), 'the other did not open');
      ok(await until(async () => (await stage()) === '', 60000), 'never written');
      await sleep(500);
      eq(await val(), '', 'in the wrong terminal');
      await page.evaluate(([s, i]) => openSession(s, i, 'first'), [S, wins[0]]);
      ok(await until(async () => HEARD.test(await val())), `not in its own: ${await val()}`);
      await page.fill('#chat-input', '');
    });
    await check('the page goes to the back: what was said until then is kept', async () => {
      await speak(1000);
      await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); delete document.hidden; });
      ok(await until(async () => HEARD.test(await val()), 60000), await val());
      await page.fill('#chat-input', '');
    });
    await check('the connection is gone for a moment: it is sent again', async () => {
      let lost = 0;
      await page.route('**/api/speech/transcribe*', (r) => { if (lost++ < 2) r.abort('connectionfailed'); else r.continue(); });
      await speak(1000); await done();
      ok(HEARD.test(await val()), await val());
      eq(lost, 3);
      await page.unroute('**/api/speech/transcribe*');
      await page.fill('#chat-input', '');
    });
    await check('a microphone that is not allowed is said', async () => {
      await page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('no', 'NotAllowedError'); }; });
      await mic();
      ok(await until(() => page.evaluate(() => /microphone is not allowed/.test(document.getElementById('toast-container').textContent))), 'no word of it');
      eq(await stage(), '');
    });
    if (REAL) return;

    await check('Settings: each model with what it takes; what does not fit says why', async () => {
      await page.route('**/api/speech', async (r) => {
        const j = await (await r.fetch()).json();
        const big = j.models.find((m) => m.id === MODELS[1].id);
        big.unfit = 'Needs a computer with 5 GB of memory; this one has 2.0 GB.';
        r.fulfill({ json: j });
      });
      await page.evaluate(() => { document.getElementById('speech-section').scrollIntoView(); openAppearanceDrawer(); });
      await page.tap('#speech-summary');
      eq(await page.locator('.speech-model').count(), MODELS.length);
      const first = await page.locator('.speech-model').first().textContent();
      for (const w of ['Recommended', 'to download', 'of memory while in use', 'of words wrong in tests', 'Download']) ok(first.includes(w), `${w}: ${first}`);
      ok(/In use.*Remove/.test(await page.locator(`.speech-model[data-model="${small.id}"]`).textContent()));
      const no = page.locator('.speech-model').nth(1);
      ok(/this one has 2\.0 GB/.test(await no.textContent()) && await no.locator('button').count() === 0, await no.textContent());
      const over = await page.evaluate(() => { const c = document.querySelector('#appearance-drawer .sheet-card'); return c.scrollWidth - c.clientWidth; });
      ok(over <= 0, `${over}px too wide`);
      await shot('4-settings');
      await page.locator('.speech-model').last().scrollIntoViewIfNeeded(); await shot('5-settings-end');
      await page.unroute('**/api/speech');
    });
    await check('Settings: a download shows how far it is, and can be cancelled', async () => {
      const id = MODELS[0].id; let at = null;
      await page.route(/\/api\/speech(\/install|\/cancel)?$/, async (r) => {
        const u = r.request().url();
        if (u.endsWith('/install')) { eq(r.request().postDataJSON(), { model: id }); at = 2e8; r.fulfill({ json: { ok: true } }); return; }
        if (u.endsWith('/cancel')) { at = null; r.fulfill({ json: { ok: true } }); return; }
        const j = await (await r.fetch()).json();
        if (at) j.job = { id, done: at += 1e7, total: 6.8e8, step: 'download' };
        r.fulfill({ json: j });
      });
      const row = page.locator(`.speech-model[data-model="${id}"]`);
      await page.evaluate(() => UptelSpeech.settings());
      await row.getByRole('button', { name: 'Download' }).tap();
      ok(await until(async () => /2[2-9]0 MB of 680 MB/.test(await row.textContent())), await row.textContent());
      await shot('6-downloading');
      await row.getByRole('button', { name: 'Cancel' }).tap();
      ok(await until(async () => /Download$/.test(await row.textContent())), await row.textContent());
      await page.unroute(/\/api\/speech(\/install|\/cancel)?$/);
    });
    await check('Settings: the check of this computer, and what it says of each model', async () => {
      let at = 0; // 0: not checked, 1: downloading, 2: measuring, 3: done
      const paths = /\/api\/speech(\/check)?$/;
      await page.route(paths, async (r) => {
        if (r.request().url().endsWith('/check')) { at = 1; r.fulfill({ json: { ok: true } }); return; }
        const j = await (await r.fetch()).json();
        j.check = { size: 5.5e7, done: at === 3, unfit: null };
        j.job = at === 1 || at === 2 ? { id: 'check', done: 2e7, total: 5.5e7, step: at === 1 ? 'download' : 'try' } : null;
        // A slow computer: the one with the fewest mistakes would not keep up.
        if (at === 3) j.models.forEach((m, i) => { m.guess = [1.2, 0.6, 2.6, null][i]; m.speed = i === 3 ? 7 : null; m.best = i === 2; });
        r.fulfill({ json: j });
      });
      const box = page.locator('#speech-check');
      await page.evaluate(() => UptelSpeech.settings());
      ok(await until(async () => /downloads 55 MB/.test(await box.textContent())), await box.textContent());
      await page.locator('#speech-summary').scrollIntoViewIfNeeded(); await shot('7-check');
      await box.getByRole('button', { name: 'Check this computer' }).tap();
      ok(await until(async () => /20 MB of 55 MB.*Cancel/.test(await box.textContent())), await box.textContent());
      ok(await page.locator('.speech-model button', { hasText: 'Download' }).first().isDisabled(), 'two downloads at once');
      at = 2;
      ok(await until(async () => /Measuring/.test(await box.textContent())), await box.textContent());
      at = 3;
      ok(await until(async () => /Check again/.test(await box.textContent())), await box.textContent());
      ok((await box.textContent()).startsWith(`For this computer: ${MODELS[2].name}.`), await box.textContent());
      const said = await page.locator('.speech-model').allTextContents();
      ok(/Probably too slow on this computer/.test(said[0]) && !/Recommended/.test(said[0]), said[0]);
      ok(/Recommended/.test(said[2]) && /Here: about 3× as fast/.test(said[2]), said[2]);
      ok(/Here: 7× as fast/.test(said[3]), said[3]);
      await shot('8-checked');
      await page.unroute(paths);
      await page.evaluate(() => UptelSpeech.settings());
    });
    await check('Settings: another model, its names, and none at all', async () => {
      putModel(MODELS[0], 'good');
      await page.evaluate(() => UptelSpeech.settings());
      await page.locator(`.speech-model[data-model="${MODELS[0].id}"]`).getByRole('button', { name: 'Use this one' }).tap();
      await page.waitForSelector('#speech-words-box:not([hidden])');
      await page.fill('#speech-words', 'BlueHeron');
      await page.locator('#appearance-title').tap();
      ok(await until(async () => (await (await fetch(`${base}/api/speech`)).json()).words === 'BlueHeron'), 'the names were not kept');
      for (const m of [MODELS[0], small]) {
        const b = page.locator(`.speech-model[data-model="${m.id}"]`).getByRole('button', { name: 'Remove' });
        await b.tap(); await b.waitFor({ state: 'detached' });
      }
      await page.evaluate(() => closeAppearanceDrawer());
      ok(await until(async () => !await page.isVisible('#chat-mic')), 'a microphone with nothing behind it');
    });
    await check('no script errors', async () => eq(errors, []));
  } catch (e) { results.push(false); console.log(`FAIL set-up: ${e.stack}\n${log.slice(-1500)}`); } finally {
    await browser.close().catch(() => {});
    srv.kill();
    if (ENGINE === 'tmux') endTmux(env);
    else spawnSync(process.execPath, [path.join(ROOT, 'bin', 'uptel'), `--ns=${env.UPTELIER_UPTELD_NS}`, `--state-dir=${env.UPTELD_STATE_DIR}`, 'shutdown'], { env, timeout: 10000 });
    await sleep(300);
    try { fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { console.log(`left: ${DIR} (${e.code})`); }
    const bad = results.filter((r) => !r).length;
    console.log(`${results.length - bad}/${results.length} passed`);
    process.exit(bad ? 1 : 0);
  }
})();
