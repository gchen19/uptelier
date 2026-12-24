#!/usr/bin/env node
// latency-bench (#146): time what a phone user feels, through netem-proxy.
//
//   node scripts/latency-bench.js --server http://127.0.0.1:7690 --session dev-hub \
//        [--profiles local,phone] [--chrome <path to chrome.exe>] [--reps 5]
//
// Needs a running hearthbay (native engine) at --server. For each network
// profile it starts a proxy in-process, loads the app through it in an
// iPhone-sized Chromium, and reports (ms):
//   load      navigation -> app script ready (all startup requests done)
//   open      openSession() -> chat view showing the shell prompt
//   open      (after --dwell ms on the list, default 3000, when prefetch runs)
//   sendShown composer Enter -> the sent text visible (optimistic line)
//   sendEcho  composer Enter -> the shell's echo of it on screen
//   echoShown one keystroke in the terminal view -> visible (prediction)
//   echo      one keystroke -> the server's echo in the buffer
//   key       one keybar key over HTTP (POST /api/key round trip)
// plus requests and bytes transferred during load.
const path = require('path');
const { createProxy } = require('./netem-proxy');

const PROFILES = {
  local: { rtt: 0, jitter: 0, kbps: 0, stall: '0:0', setupRtts: 0 },
  // What George's phone saw on 2026-12-04: ~300ms RTT direct over Tailscale,
  // occasional loss. 1 Mbit/s is a congested mobile link.
  phone: { rtt: 300, jitter: 40, kbps: 1000, stall: '0.02:600', setupRtts: 3 },
  // A bad day: 3G-ish bandwidth, more loss.
  bad: { rtt: 500, jitter: 120, kbps: 400, stall: '0.05:1000', setupRtts: 3 },
};

function args(argv) {
  const o = { server: 'http://127.0.0.1:7690', session: 'dev-hub', profiles: 'local,phone', reps: 5, port: 7691, dwell: 3000 };
  for (let i = 0; i < argv.length; i++) o[argv[i].replace(/^--/, '')] = argv[++i];
  o.reps = Number(o.reps);
  o.port = Number(o.port);
  o.dwell = Number(o.dwell);
  return o;
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.floor(s.length / 2)]) : NaN; };

async function bench(o, name, chromium, devices) {
  const target = new URL(o.server);
  const proxy = createProxy({ listen: o.port, target: `${target.hostname}:${target.port}`, ...PROFILES[name] });
  await new Promise((r) => proxy.listen(o.port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${o.port}`;
  const api = (p, init = {}) => fetch(o.server + p, { headers: { 'content-type': 'application/json', origin: o.server }, ...init });

  const mark = `bench${Date.now() % 100000}`;
  await api(`/api/session/${o.session}`, { method: 'POST', body: JSON.stringify({ name: mark, shell: true }) });
  await new Promise((r) => setTimeout(r, 2500));
  const w = (await (await api('/api/windows')).json()).find((x) => x.name === mark);

  const browser = await chromium.launch(o.chrome ? { executablePath: o.chrome } : {});
  const ctx = await browser.newContext({ ...devices['iPhone 13'] });
  const page = await ctx.newPage();
  let reqs = 0, bytes = 0;
  page.on('requestfinished', async (rq) => {
    reqs++;
    try { const s = await rq.sizes(); bytes += s.responseBodySize + s.responseHeadersSize; } catch (_) {}
  });
  const out = { profile: name };
  let stage = 'load';
  try {
    let t = Date.now();
    await page.goto(base + '/', { waitUntil: 'load' });
    await page.waitForFunction(() => typeof openSession === 'function');
    out.load = Date.now() - t;
    out.loadReqs = reqs;
    out.loadKB = Math.round(bytes / 1024);

    // A person looks at the list before tapping; that's when the terminal
    // scripts prefetch. --dwell 0 measures a cold tap.
    await page.waitForTimeout(o.dwell);

    stage = 'open';
    t = Date.now();
    await page.evaluate(([s, i, n]) => openSession(s, i, n), [w.session, w.index, mark]);
    await page.waitForFunction(() => /PS [A-Z]:\\/.test((document.querySelector('#chat-live') || {}).textContent || ''), null, { timeout: 60000 });
    out.open = Date.now() - t;

    // In-page monitor: when did `shownFn` and `doneFn` first become true,
    // relative to now? Polled every frame and ms, so it's not quantised by
    // Playwright's round trips.
    const monitor = (shownSrc, doneSrc, arg) => page.evaluate(([a, b, x]) => {
      const shown = new Function('x', `return (${a})`);
      const done = new Function('x', `return (${b})`);
      const m = window.__m = { t0: performance.now(), shown: null, done: null };
      const poll = () => {
        const t = performance.now() - m.t0;
        try { if (m.shown == null && shown(x)) m.shown = t; } catch (_) {}
        try { if (m.done == null && done(x)) m.done = t; } catch (_) {}
        if (m.done == null) setTimeout(poll, 1);
      };
      poll();
    }, [shownSrc, doneSrc, arg]);
    const settle = async () => {
      await page.waitForFunction(() => window.__m && window.__m.done != null, null, { timeout: 30000, polling: 20 });
      return page.evaluate(() => window.__m);
    };

    stage = 'send';
    const sendShown = [], sendEcho = [];
    for (let i = 0; i < o.reps; i++) {
      const tok = `s${i}x${Date.now() % 1000}`;
      await page.fill('#chat-input', `# ${tok}`);
      await monitor(
        "document.querySelector('#chat-view').textContent.includes(x)",
        "document.querySelector('#chat-live').textContent.includes(x)", tok);
      await page.press('#chat-input', 'Enter');
      const m = await settle();
      sendShown.push(m.shown);
      sendEcho.push(m.done);
    }
    out.sendShown = median(sendShown);
    out.sendEcho = median(sendEcho);

    stage = 'echo';
    // Terminal view: one keystroke -> visible (prediction overlay or real
    // echo) and -> confirmed by the server's echo in the buffer.
    await page.evaluate(() => { if (chatActive()) toggleChatView(); });
    await page.waitForTimeout(300);
    const shownE = [], doneE = [];
    const echoed = "(() => { const b = nativeTerm.term.buffer.active; const l = b.getLine(b.baseY + b.cursorY); return l && l.translateToString(true).endsWith(x); })()";
    for (let i = 0; i < o.reps * 2; i++) {
      const ch = String.fromCharCode(97 + (i % 26));
      await monitor(
        `${echoed} || (nativeTerm.predictEl && !nativeTerm.predictEl.hidden && nativeTerm.predictEl.textContent.endsWith(x))`,
        echoed, ch);
      await page.keyboard.type(ch);
      const m = await settle();
      // The first keystrokes calibrate the predictor; report the later half.
      if (i >= o.reps) { shownE.push(m.shown); doneE.push(m.done); }
      await page.waitForTimeout(50);
    }
    out.echoShown = median(shownE);
    out.echo = median(doneE);
    await page.keyboard.press('Escape').catch(() => {});

    stage = 'key';
    const keys = [];
    for (let i = 0; i < o.reps; i++) {
      keys.push(await page.evaluate(async () => { const t0 = performance.now(); await sendChord('End'); return performance.now() - t0; }));
    }
    out.key = median(keys);
    await page.evaluate(() => { try { localStorage.removeItem('hb.chatView'); } catch (_) {} });
  } catch (e) {
    out.error = `${stage}: ${String(e.message).split('\n')[0]}`;
  } finally {
    await browser.close();
    await api(`/api/session/${w.session}/${w.index}`, { method: 'DELETE' });
    await new Promise((r) => proxy.close(r));
  }
  return out;
}

(async () => {
  const o = args(process.argv.slice(2));
  const { chromium, devices } = require(path.join(__dirname, '..', 'node_modules', 'playwright'));
  const rows = [];
  for (const name of o.profiles.split(',')) {
    process.stderr.write(`profile ${name}...\n`);
    try {
      rows.push(await bench(o, name, chromium, devices));
    } catch (e) {
      rows.push({ profile: name, error: String(e.message).split('\n')[0] });
    }
    process.stderr.write(`${JSON.stringify(rows[rows.length - 1])}\n`);
  }
  console.table(rows);
  if (o.json) require('fs').writeFileSync(o.json, JSON.stringify(rows, null, 2));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
