#!/usr/bin/env node
// Records the README's demos: docs/demos/<name>.gif and .mp4.
//
//   FFMPEG=/path/to/ffmpeg node scripts/demos/record.js [name...]
//
// What is filmed is the app itself: a server of its own (own port, engine
// namespace, home folder and project, all in a temp folder), opened in an
// emulated phone and driven by taps. Only the agent is a stand-in that follows
// a script (agent.js), and the machine's name is replaced by "workshop".
// The stories are in stories.js. Needs an ffmpeg with libx264 (FFMPEG or PATH).

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { chromium, devices } = require('playwright');
const stories = require('./stories');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT = process.env.DEMO_OUT || path.join(ROOT, 'docs', 'demos');
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const S = 'claude-hub';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    let v = null;
    try { v = await fn(); } catch (_) { /* not yet */ }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(80);
  }
}
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.error || r.status !== 0) throw new Error(`${path.basename(cmd)}: ${r.error || r.stderr.slice(-1500)}`);
  return r.stdout;
}

// ---- the app, on its own ---------------------------------------------------------

async function startApp(story) {
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/hb-demo-'));
  const home = path.join(dir, 'home');
  const proj = path.join(home, 'projects', story.project);
  const cue = path.join(dir, 'cue');
  const next = path.join(dir, 'next'); // what the agent will write
  const ns = `demo-${process.pid}`;
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.mkdirSync(next);
  fs.symlinkSync(path.join(__dirname, 'agent.js'), path.join(dir, 'bin', 'claude')); // the name it is known by
  story.files({ proj, next, run });
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => r(n)); }); });
  const env = {
    PATH: process.env.PATH, LANG: 'en_US.UTF-8', TERM: 'xterm-256color', HOME: home, SHELL: '/bin/bash', BASH_SILENCE_DEPRECATION_WARNING: '1',
    UPTELIER_PORT: String(port), UPTELIER_HOST: '127.0.0.1', UPTELIER_ENGINE: 'native', UPTELIER_UPTELD_NS: ns, UPTELD_SPAWN: 'detached',
    UPTELD_STATE_DIR: path.join(dir, 'state'), UPTELIER_AGENT_SESSIONS_DIR: path.join(dir, 'rec'), UPTELIER_TMUX_MIRROR: '0', UPTELIER_STATUS_POLL_MS: '500',
    UPTELIER_SESSION_CWD: proj, TMUX_SESSIONS: S, UPLOAD_DIR: path.join(dir, 'up'), PUSH_ENABLED: '0', UPTELIER_USAGE: '0',
  };
  const log = fs.openSync(path.join(dir, 'server.log'), 'w');
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: ['ignore', log, log] });
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    srv.kill('SIGTERM');
    spawnSync(process.execPath, [path.join(ROOT, 'bin', 'uptel'), `--ns=${ns}`, `--state-dir=${env.UPTELD_STATE_DIR}`, 'shutdown'], { env });
    await sleep(300);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  try {
    await until(() => fetch(`${base}/api/hostname`).then((r) => r.ok), 'the server');
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const windows = () => fetch(`${base}/api/windows`).then((r) => r.json());
    const index = {};
    for (const [n, w] of story.windows.entries()) {
      const made = await (await post(`/api/session/${S}`, { tool: 'shell', cwd: proj, title: w.title })).json();
      index[w.title] = made.index;
      await until(async () => (await (await fetch(`${base}/api/capture/${S}/${made.index}`)).text()).trim(), 'a prompt');
      let text = w.run;
      if (w.script) {
        const f = path.join(dir, `script-${n}.json`);
        fs.writeFileSync(f, JSON.stringify(w.script));
        text = `clear; DEMO_CUE=${cue} DEMO_NEXT=${next} DEMO_SCRIPT=${f} ${process.execPath} ${path.join(dir, 'bin', 'claude')}`;
      }
      await post(`/api/paste/${S}/${made.index}`, { text, submit: true });
      if (w.script) await until(async () => (await windows()).some((x) => x.index === made.index && x.agent === 'claude'), `the agent in ${w.title}`);
    }
    return { base, index, project: story.project, stop, dir, cue: () => fs.writeFileSync(cue, '') };
  } catch (e) { await stop(); throw e; }
}

// ---- a device, and a camera on it ------------------------------------------------

async function openDevice(browser, app, kind, dir) {
  const ctx = await browser.newContext(kind === 'phone'
    ? { ...devices['iPhone 13'], defaultBrowserType: undefined, deviceScaleFactor: 2, viewport: { width: 390, height: 700 } }
    : { viewport: { width: 960, height: 640 }, deviceScaleFactor: 2 });
  await ctx.route('**/api/hostname', async (r) => { const x = await r.fetch(); await r.fulfill({ json: { ...(await x.json()), hostname: 'workshop' } }); });
  // Where the finger is.
  await ctx.addInitScript(() => {
    const dots = [];
    window.__finger = (x, y, down, n = 0) => {
      let dot = dots[n];
      if (!dot) { dot = dots[n] = document.createElement('div'); dot.style.cssText = 'position:fixed;z-index:2147483647;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;background:rgba(30,90,200,.28);border:2px solid rgba(30,90,200,.75);pointer-events:none;box-sizing:border-box;transition:opacity .2s,transform .12s'; document.documentElement.append(dot); }
      if (down !== null) { dot.style.left = `${x}px`; dot.style.top = `${y}px`; }
      dot.style.opacity = down === null ? 0 : 1; dot.style.transform = down ? 'scale(.78)' : 'scale(1)';
    };
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', (e) => console.error(`  page error: ${e.message}`));
  await page.goto(app.base);
  await until(() => page.evaluate(() => lastWindows.length > 0), 'the list');

  const finger = (x, y, down) => page.evaluate(([a, b, c]) => window.__finger(a, b, c), [x, y, down]);
  const d = {
    kind, page, frames: [],
    open: async (title) => {
      await page.evaluate(([s, i]) => pickWindow(s, i), [S, app.index[title]]);
      await until(() => page.evaluate((i) => currentIndex === i && nativeTerm.ws && nativeTerm.ws.readyState === 1, app.index[title]), title);
      // The header names the folder once the server has seen the shell go there.
      await until(() => page.evaluate((p) => new RegExp(`Claude · \\w+ · ${p}`).test(document.querySelector('#session-view').innerText), app.project), 'the folder');
      await sleep(900);
    },
    async tap(target, { wait = 450 } = {}) {
      const el = typeof target === 'string' ? page.locator(target).first() : target;
      await el.waitFor({ state: 'visible' });
      await el.scrollIntoViewIfNeeded();
      const b = await el.boundingBox();
      const x = b.x + b.width / 2, y = b.y + b.height / 2;
      await finger(x, y, false); await sleep(260); await finger(x, y, true); await sleep(110);
      if (kind === 'phone') await el.tap(); else await el.click();
      await finger(x, y, null);
      await sleep(wait);
    },
    async drag(points, ms = 900) {
      const [first, ...rest] = points;
      await finger(...first, true);
      await page.mouse.move(...first); await page.mouse.down();
      let at = first;
      for (const to of rest) {
        const n = Math.max(2, Math.round(ms / rest.length / 40));
        for (let i = 1; i <= n; i++) {
          const x = at[0] + (to[0] - at[0]) * i / n, y = at[1] + (to[1] - at[1]) * i / n;
          await page.mouse.move(x, y); await finger(x, y, true); await sleep(28);
        }
        at = to;
      }
      await page.mouse.up(); await finger(...at, null);
    },
    // Two fingers around a point: zooms in `by` times, or out below 1.
    async pinch([x, y], by, ms = 1200) {
      const cdp = await ctx.newCDPSession(page);
      const touch = (type, r) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: r ? [{ x: x - r, y: y - r, id: 0 }, { x: x + r, y: y + r, id: 1 }] : [] });
      const both = (r) => page.evaluate(([a, b, c]) => { window.__finger(a - c, b - c, true, 0); window.__finger(a + c, b + c, true, 1); }, [x, y, r]);
      // The screen is not wide enough for much more than 3 times: again, then.
      const times = Math.max(1, Math.ceil(Math.log(by) / Math.log(3))), each = by ** (1 / times), from = 45, n = Math.round(ms / times / 40);
      for (let t = 0; t < times; t++) {
        await both(from); await touch('touchStart', from);
        for (let i = 1; i <= n; i++) { const r = from * each ** (i / n); await touch('touchMove', r); await both(r); await sleep(28); }
        await touch('touchEnd');
        await page.evaluate(() => { window.__finger(0, 0, null, 0); window.__finger(0, 0, null, 1); });
        await sleep(200);
      }
      await cdp.detach();
    },
    // One finger, as touch: for views where a mouse drag means something else.
    async swipe([x0, y0], [x1, y1], ms = 700) {
      const cdp = await ctx.newCDPSession(page), n = Math.round(ms / 40);
      const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 0 }] });
      await finger(x0, y0, true); await touch('touchStart', x0, y0);
      for (let i = 1; i <= n; i++) { const x = x0 + (x1 - x0) * i / n, y = y0 + (y1 - y0) * i / n; await touch('touchMove', x, y); await finger(x, y, true); await sleep(28); }
      await touch('touchEnd'); await finger(x1, y1, null);
      await cdp.detach();
    },
    async type(sel, text, delay = 38) { await page.locator(sel).focus(); await page.keyboard.type(text, { delay }); },
    async film() {
      const cdp = await ctx.newCDPSession(page);
      const vp = page.viewportSize();
      cdp.on('Page.screencastFrame', (f) => {
        const file = path.join(dir, `${kind}-${String(d.frames.length).padStart(5, '0')}.jpg`);
        fs.writeFileSync(file, Buffer.from(f.data, 'base64'));
        d.frames.push({ file, at: f.metadata.timestamp * 1000 });
        cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
      });
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 95, maxWidth: vp.width * 2, maxHeight: vp.height * 2 });
      d.cut = () => cdp.send('Page.stopScreencast');
    },
  };
  return d;
}

// ---- the picture around it -------------------------------------------------------

// Where each screen sits on the stage, in CSS pixels.
const LAYOUT = {
  phone: { w: 880, h: 760, text: { x: 44, w: 360 }, screens: { phone: { x: 446, y: 30, w: 390, h: 700 } } },
  both: { w: 1200, h: 700, text: { x: 44, w: 1112 }, screens: { desk: { x: 44, y: 150, w: 750, h: 500 }, phone: { x: 860, y: 128, w: 296, h: 531 } } },
};
const stage = (story, L, now) => `<!doctype html><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}body{width:${L.w}px;height:${L.h}px;overflow:hidden;font-family:-apple-system,"SF Pro Text","Segoe UI",Roboto,sans-serif;color:#1b222c}
.hole{position:absolute;border-radius:var(--r);box-shadow:0 0 0 3000px #e7e3da}
.rim{position:absolute;border-radius:calc(var(--r) + 9px);border:9px solid #20262f;box-shadow:0 14px 40px rgba(40,34,20,.22)}
.t{position:absolute;left:${L.text.x}px;width:${L.text.w}px}
h1{font-size:${L === LAYOUT.both ? 32 : 36}px;line-height:1.14;letter-spacing:-.6px;font-weight:700}
ol{list-style:none;padding:0}li{color:#6b6a63;font-size:18px;line-height:1.35}li.now{color:#1b222c;font-weight:600}li.later{color:#a19e94}
.phone ol{margin-top:34px}.phone li{padding:11px 0 11px 18px;border-left:3px solid #cfcabd}.phone li.now{border-color:#1d5cc4}
.both ol{display:flex;gap:34px;margin-top:14px}.both li{padding-top:7px;border-top:3px solid #cfcabd;flex:1;font-size:17px}.both li.now{border-color:#1d5cc4}
</style><body class="${story.layout}">
${Object.entries(L.screens).slice(0, 1).map(([k, r]) => `<div class="hole" style="--r:${k === 'phone' ? 34 : 10}px;left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px"></div>`).join('')}
${Object.entries(L.screens).map(([k, r]) => `<div class="rim" style="--r:${k === 'phone' ? 34 : 10}px;left:${r.x - 9}px;top:${r.y - 9}px;width:${r.w + 18}px;height:${r.h + 18}px"></div>`).join('')}
<div class="t" style="top:${story.layout === 'phone' ? 150 : 30}px"><h1>${story.title}</h1><ol>${story.steps.map((s, i) => `<li class="${i === now ? 'now' : i > now ? 'later' : ''}">${s}</li>`).join('')}</ol></div>`;
// Rounded corners of the second screen: its video lies on top of the stage.
const mask = (r, radius) => `<!doctype html><style>*{margin:0}body{width:${r.w}px;height:${r.h}px;background:#000}div{width:100%;height:100%;border-radius:${radius}px;background:#fff}</style><div></div>`;

async function edit(browser, story, devs, marks, t0, t1, dir) {
  const L = LAYOUT[story.layout];
  const pg = await (await browser.newContext({ viewport: { width: L.w, height: L.h }, deviceScaleFactor: 2 })).newPage();
  const args = [];
  const input = (...a) => { args.push(...a); return args.filter((x) => x === '-i').length - 1; };
  const names = Object.keys(L.screens);
  const video = {};
  for (const d of devs) {
    // Frames come when something changes: each stays until the next.
    const shown = d.frames.filter((f) => f.at < t1);
    const first = Math.max(0, shown.findLastIndex((f) => f.at <= t0));
    const use = shown.slice(first);
    const list = use.map((f, i) => `file '${f.file}'\nduration ${(Math.max(1, (i + 1 < use.length ? use[i + 1].at : t1) - Math.max(t0, f.at)) / 1000).toFixed(4)}`).join('\n');
    const file = path.join(dir, `${d.kind}.txt`);
    fs.writeFileSync(file, `${list}\nfile '${use[use.length - 1].file}'\n`);
    video[d.kind] = input('-f', 'concat', '-safe', '0', '-i', file);
  }
  const secs = (t1 - t0) / 1000;
  const f = [`color=c=0xe7e3da:s=${L.w * 2}x${L.h * 2}:r=30:d=${secs.toFixed(3)}[bg]`];
  const main = L.screens[names[0]];
  const fit = (r) => `fps=30,scale=${r.w * 2}:${r.h * 2}:flags=lanczos,setsar=1`;
  f.push(`[${video[names[0]]}:v]${fit(main)}[v0]`, `[bg][v0]overlay=${main.x * 2}:${main.y * 2}:eof_action=repeat[s0]`);
  let last = 's0';
  for (let i = 0; i < story.steps.length; i++) {
    await pg.setContent(stage(story, L, i));
    const png = path.join(dir, `stage-${i}.png`);
    await pg.screenshot({ path: png, omitBackground: true });
    const n = input('-i', png);
    const from = i ? (marks[i] - t0) / 1000 : 0, to = i + 1 < marks.length ? (marks[i + 1] - t0) / 1000 : secs + 1;
    f.push(`[${last}][${n}:v]overlay=0:0:enable='gte(t,${from.toFixed(3)})*lt(t,${to.toFixed(3)})'[c${i}]`);
    last = `c${i}`;
  }
  if (names[1]) {
    const r = L.screens[names[1]];
    await pg.setViewportSize({ width: r.w, height: r.h });
    await pg.setContent(mask(r, 34));
    const png = path.join(dir, 'mask.png');
    await pg.screenshot({ path: png });
    const m = input('-loop', '1', '-t', secs.toFixed(3), '-i', png);
    f.push(`[${video[names[1]]}:v]${fit(r)},format=rgb24[v1]`, `[${m}:v]fps=30,format=gray[m1]`, `[v1][m1]alphamerge[p1]`, `[${last}][p1]overlay=${r.x * 2}:${r.y * 2}:eof_action=repeat[both]`);
    last = 'both';
  }
  f.push(`[${last}]format=yuv420p[out]`);
  fs.mkdirSync(OUT, { recursive: true });
  const { fps = 12, colors = 160 } = story.gif || {};
  const mp4 = path.join(OUT, `${story.name}.mp4`), gif = path.join(OUT, `${story.name}.gif`);
  run(FFMPEG, ['-y', '-loglevel', 'error', ...args, '-filter_complex', f.join(';'), '-map', '[out]', '-t', secs.toFixed(3), '-c:v', 'libx264', '-crf', '23', '-preset', 'medium', '-movflags', '+faststart', mp4]);
  run(FFMPEG, ['-y', '-loglevel', 'error', '-i', mp4, '-vf', `fps=${fps},scale=${L.w}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=${colors}:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`, gif]);
  const mb = (p) => `${(fs.statSync(p).size / 1e6).toFixed(1)} MB`;
  console.log(`${story.name}: ${secs.toFixed(1)} s, gif ${mb(gif)}, mp4 ${mb(mp4)}`);
}

// ---- one demo --------------------------------------------------------------------

async function record(name) {
  const story = { name, ...stories[name] };
  const app = await startApp(story);
  const dir = path.join(app.dir, 'film');
  fs.mkdirSync(dir);
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  try {
    const devs = [];
    for (const k of Object.keys(LAYOUT[story.layout].screens)) devs.push(await openDevice(browser, app, k, dir));
    const by = Object.fromEntries(devs.map((d) => [d.kind, d]));
    if (story.before) await story.before({ ...by, app, sleep, until });
    for (const d of devs) await d.film();
    await sleep(400);
    const t0 = Date.now(), marks = [t0];
    const step = (n) => { marks[n] = Date.now(); };
    await story.play({ ...by, app, sleep, until, step });
    const t1 = Date.now();
    for (const d of devs) await d.cut();
    if (marks.length !== story.steps.length) throw new Error(`${name}: ${marks.length} steps played, ${story.steps.length} captions`);
    await edit(browser, story, devs, marks, t0, t1, dir);
  } catch (e) {
    for (const [i, p] of browser.contexts().flatMap((c) => c.pages()).entries()) await p.screenshot({ path: `/tmp/hb-demo-fail-${name}-${i}.png` }).catch(() => {});
    throw e;
  } finally {
    await browser.close().catch(() => {});
    await app.stop();
  }
}

(async () => {
  const names = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  for (const n of names) if (!stories[n]) throw new Error(`no such demo: ${n} (there are ${Object.keys(stories).join(', ')})`);
  for (const n of names.length ? names : Object.keys(stories)) await record(n);
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
