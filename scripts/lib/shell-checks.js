// The app shell: the list, the layers over the terminal, and Back. Part of
// scripts/e2e.js; needs only a running server, on any engine. It makes its own
// terminals over the API and closes them again.
//
//   URL=http://localhost:7682 node scripts/lib/shell-checks.js [part of a name]

const { devices } = require('playwright');

const PHONE = { ...devices['iPhone 14 Pro'] };
delete PHONE.defaultBrowserType;
const DESK = { viewport: { width: 1440, height: 900 } };
const SESSION = 'claude-hub';

async function runShellChecks({ browser, url, assert, only = '' }) {
  const made = new Set();
  async function api(method, path, body) {
    const r = await fetch(url + path, {
      method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
    });
    return r.json().catch(() => ({}));
  }
  async function make(name) {
    const r = await api('POST', `/api/session/${SESSION}`, { tool: 'shell', name });
    if (!Number.isInteger(r.index)) throw new Error(`could not make ${name}: ${JSON.stringify(r)}`);
    made.add(r.index);
    return r.index;
  }
  async function kill(index) {
    made.delete(index);
    const r = await api('DELETE', `/api/session/${SESSION}/${index}`);
    if (!r.ok) console.log(`  • could not close ${index}: ${JSON.stringify(r)}`);
  }

  async function open(opts, { path = '/', init, before, worker } = {}) {
    const ctx = await browser.newContext(opts);
    // page.route() doesn't see what a service worker fetches. (Playwright's own
    // way to block them throws in sandboxed frames.)
    if (!worker) await ctx.addInitScript(() => { delete Navigator.prototype.serviceWorker; });
    if (init) await ctx.addInitScript(init);
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push(e.message));
    if (before) await before(page);
    await page.goto(url + path);
    await page.waitForFunction(() => !document.querySelector('#window-list .loading-state'));
    return page;
  }
  // The real list, changed on its way to the page.
  const listed = (page, change) => page.route('**/api/windows', async (r) => {
    try { await r.fulfill({ json: change(await (await r.fetch()).json()) }); } catch (_) { /* the page is gone */ }
  });
  // What the server says about itself, with some of it changed.
  const hostname = (page, change) => page.route('**/api/hostname', async (r) => r.fulfill({ json: { ...await (await r.fetch()).json(), ...change } }));
  // Is terminal i the one that is open and drawn? (ttyd's is in a frame.)
  const openIs = (page, i) => page.evaluate((n) => currentIndex === n && (termBackend !== 'native' || nativeTerm.index === n), i);
  const row = (i) => `.swipe-container[data-session="${SESSION}"][data-index="${i}"]`;
  const pick = async (page, i) => {
    await page.evaluate(([s, n]) => pickWindow(s, n), [SESSION, i]);
    await page.waitForFunction((n) => currentIndex === n && !openInFlight, i);
  };
  // Playwright returns before the page has seen the traversal.
  const back = async (page) => { await page.evaluate(() => history.back()); await page.waitForTimeout(250); };
  const layers = (page) => page.evaluate(() => backStack.map((e) => e.name).join(','));
  const settled = (page) => page.waitForFunction(() => histGoing === null && !histTimer && histDepth === backStack.length);
  const toast = (page) => page.evaluate(() => Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent).join(' | '));
  const isOpen = (page, id) => page.evaluate((x) => document.getElementById(x).classList.contains('open'), id);

  async function check(name, fn) {
    if (only && !name.includes(only)) return;
    console.log(`\nshell: ${name}`);
    const pages = [];
    const openPage = async (...a) => { const p = await open(...a); pages.push(p); return p; };
    try {
      await fn(openPage);
      for (const p of pages) assert(!p.errors.length, `no script errors${p.errors.length ? `: ${p.errors.join('; ')}` : ''}`);
    } catch (err) {
      assert(false, `${name}: ${err.message.split('\n')[0]}`);
    }
    for (const p of pages) await p.context().close();
  }

  const a = await make('shell-a');
  const b = await make('shell-b');
  try {
    for (const [device, opts] of [['phone', PHONE], ['desktop', DESK]]) {
      await check(`close from the details sheet (${device})`, async (openPage) => {
        const c = await make('shell-c');
        const page = await openPage(opts);
        await pick(page, c);
        await page.evaluate(() => openWindowSheet());
        await page.click('[data-ws="kill"]');
        await page.waitForTimeout(400);
        assert(await isOpen(page, 'confirm-modal'), 'the question stays open');
        assert(/^Close “shell-c”\?/.test(await page.textContent('#confirm-modal-message')), 'and names the terminal');
        await page.click('#confirm-modal [data-confirm="yes"]');
        await page.waitForFunction(() => currentSession === null);
        made.delete(c);
        assert(/Closed “shell-c”/.test(await toast(page)), 'back on the list, with a word about it');
        await settled(page);
        assert((await page.locator(row(c)).count()) === 0, 'its row is gone at once');
        assert(!/[?&]s=/.test(page.url()), 'the address no longer names it');
      });
    }

    await check('one layer replaces another', async (openPage) => {
      const page = await openPage(PHONE);
      await pick(page, a);
      page.evaluate(() => { addCustomMacro(); });
      await page.fill('#input-modal-input', 'mine');
      await page.click('#input-modal [data-input="ok"]');
      await page.waitForTimeout(400);
      assert(await isOpen(page, 'input-modal') && /Macro text/.test(await page.textContent('#input-modal-title')), 'the second question of a new macro stays open');
      await page.fill('#input-modal-input', 'echo hi');
      await page.click('#input-modal [data-input="ok"]');
      await page.waitForTimeout(200);
      assert(await page.evaluate(() => userMacros.some((m) => m.label === 'mine')), 'the macro is saved');

      await page.evaluate(() => { openFiles(); openGitView(); openDiffView({ path: 'nope.txt', status: 'modified' }); });
      await settled(page);
      await page.click('#fb-diffview-open');
      await page.waitForTimeout(400);
      assert((await layers(page)) === 'session,files,gitview,codeview', `File in a diff opens the file (${await layers(page)})`);
      assert(await page.evaluate(() => {
        const r = document.getElementById('fb-codeview-name').parentElement.getBoundingClientRect();
        return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).closest('#fb-codeview');
      }), 'in front of the list of changes, not behind it');
      await settled(page);
      for (const left of ['session,files,gitview', 'session,files', 'session', '']) {
        await back(page);
        assert((await layers(page)) === left, `Back leaves ${left || 'the list'}`);
      }
      assert(page.url().startsWith(url), 'and never leaves the app');
    });

    await check('history survives quick taps and a reload', async (openPage) => {
      const page = await openPage(PHONE);
      await pick(page, a);
      await page.evaluate(() => {
        for (let i = 0; i < 6; i++) { openAppearanceDrawer(); closeAppearanceDrawer(); }
        openAppearanceDrawer();
      });
      await page.waitForTimeout(400);
      assert(await isOpen(page, 'appearance-drawer'), 'open, close, open ends open');
      await settled(page);
      await back(page);
      assert(!(await isOpen(page, 'appearance-drawer')) && (await layers(page)) === 'session', 'one Back closes it, and only it');
      const len = await page.evaluate(() => history.length);
      for (let i = 0; i < 2; i++) {
        await page.reload();
        await page.waitForFunction((n) => currentIndex === n && !openInFlight, a);
        await settled(page);
      }
      assert(true, 'a reload comes back to the same terminal');
      assert((await page.evaluate(() => history.length)) <= len, 'without adding history');
      await back(page);
      assert(await page.evaluate(() => currentSession === null), 'and one Back still leads to the list');
    });

    for (const [device, opts] of [['phone', PHONE], ['desktop', DESK]]) {
      await check(`the open terminal ends elsewhere (${device})`, async (openPage) => {
        const c = await make('shell-d');
        const page = await openPage(opts);
        await pick(page, c);
        await page.evaluate(() => openFiles());
        await kill(c);
        await page.waitForFunction(() => currentSession === null, null, { timeout: 8000 });
        assert(/“shell-d” has ended/.test(await toast(page)), 'the list comes back and says which one ended');
        assert(!(await page.evaluate(() => document.getElementById('files-view').classList.contains('active'))), 'its file browser is gone too');
        await page.evaluate(() => { sessionEnded('gone'); });
        assert((await page.locator('.toast').count()) <= 1, `told once, however many notice (${await toast(page)})`);
      });
    }

    await check('a Back crossing our own step', async (openPage) => {
      const page = await openPage(PHONE);
      await pick(page, a);
      for (let i = 0; i < 3; i++) {
        // The user's Back is on its way when the layers are closed for another reason.
        await page.evaluate(([s, x]) => { openFiles(); openCodeView('x.txt', 'x.txt'); history.back(); setTimeout(() => pickWindow(s, x), 0); }, [SESSION, a]);
        await page.waitForTimeout(400);
        assert(page.url().startsWith(url) && (await layers(page)) === 'session', 'only the terminal is left, and the app is still open');
        await settled(page);
      }
      await page.evaluate(() => { openFiles(); history.back(); setTimeout(() => sessionEnded('gone'), 0); });
      await page.waitForTimeout(400);
      assert(page.url().startsWith(url) && await page.evaluate(() => currentSession === null && histDepth === 0), 'also when the terminal ends just then');
      await pick(page, a);
      await page.evaluate(([s, x]) => { openFiles(); history.back(); pickWindow(s, x); }, [SESSION, b]);
      await page.waitForFunction((i) => new URLSearchParams(location.search).get('i') === String(i) && currentIndex === i, b, { timeout: 8000 });
      assert(true, 'and the address ends up right');
    });

    await check('the list moved on meanwhile', async (openPage) => {
      const tag = (list) => list.map((w) => ({ ...w, uid: w.uid || `u${w.index}` }));
      let change = tag;
      const page = await openPage(DESK, { before: (p) => listed(p, (list) => change(list)) });
      await pick(page, a);
      const sent = [];
      await page.route('**/api/session/**', (r) => { sent.push(r.request().method()); return r.fulfill({ json: { ok: true } }); });
      await page.evaluate(([s, i]) => { killWindow(s, i); }, [SESSION, b]);
      change = (list) => tag(list).map((w) => (w.index === b ? { ...w, uid: 'another' } : w));
      await page.click('#confirm-modal [data-confirm="yes"]');
      await page.waitForFunction(() => /already ended/.test(document.getElementById('toast-container').textContent));
      assert(!sent.length, 'a terminal that took the number of the one to close is left alone');

      const ask = (question) => (list) => tag(list).map((w) => (w.index === b
        ? { ...w, kind: 'agent', agent: 'claude', status: 'asking', ask: { question, options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] } } : w));
      const keys = [];
      await page.route('**/api/key/**', (r) => { keys.push(r.request().postDataJSON().seq); return r.fulfill({ json: { ok: true } }); });
      const show = async () => {
        change = ask('Read it?');
        await page.evaluate(async (i) => { await refresh(); openAnswerSheet(lastWindows.find((w) => w.index === i)); }, b);
      };
      await show();
      change = ask('Delete it?');
      await page.evaluate(() => refresh());
      assert(!(await isOpen(page, 'answer-sheet')), 'a question answered elsewhere takes its sheet with it');
      await show();
      change = ask('Delete it?');
      await page.evaluate(() => document.querySelector('.answer-opt[data-n="1"]').click());
      await page.waitForTimeout(400);
      assert(!keys.length, 'and an answer never goes to the next question');
      await show();
      await page.click('.answer-opt[data-n="2"]');
      await page.waitForTimeout(300);
      assert(keys.join() === '2', 'the one still open is answered');

      await page.evaluate(([s, i]) => openWindowSheet(s, i), [SESSION, b]);
      await page.fill('#ws-title', 'half typed');
      change = (list) => tag(list).filter((w) => w.index !== a);
      await page.evaluate(() => refresh());
      assert(await page.evaluate(() => currentSession === null) && await isOpen(page, 'window-sheet')
        && (await page.inputValue('#ws-title')) === 'half typed', 'the open terminal ends, a name being typed for another stays');
      await page.keyboard.press('Escape');

      change = tag;
      await page.evaluate(() => refresh());
      await pick(page, a);
      change = () => [{ session: 'admin', index: 0, name: 'x', title: '', description: '', path: '', admin: true, locked: true, kind: 'shell', status: 'shell' }];
      await page.evaluate(() => refresh());
      assert(await page.evaluate(() => currentSession !== null), 'administrator terminals alone do not mean the others ended');
    });

    await check('a list that never answers', async (openPage) => {
      const page = await openPage(DESK, { init: () => { const real = window.setTimeout; window.setTimeout = (f, ms, ...x) => real(f, ms === 25000 ? 100 : ms, ...x); } });
      await page.waitForSelector(row(a));
      await page.route('**/api/windows', () => {});
      const given = page.waitForEvent('requestfailed', { predicate: (r) => r.url().endsWith('/api/windows'), timeout: 3000 }).then(() => true, () => false);
      page.evaluate(() => refresh()).catch(() => {});
      assert(await given, 'is given up, so it does not hold a connection for ever');
      await page.waitForSelector('#window-list .error-state');
      assert((await page.locator(row(a)).count()) === 1, 'and the rows stay');
    });

    await check('a bad answer keeps the list', async (openPage) => {
      const page = await openPage(PHONE);
      await page.waitForSelector(row(a));
      await page.focus(`${row(a)} .window-info`);
      await page.evaluate(([s, i]) => { window.kept = document.querySelector(`.swipe-container[data-session="${s}"][data-index="${i}"]`); }, [SESSION, a]);
      for (const [what, res] of [
        ['a 502 with JSON', { status: 502, contentType: 'application/json', body: '{"error":"bad gateway"}' }],
        ['a 200 that is no list', { status: 200, contentType: 'application/json', body: '{"error":"x"}' }],
        ['an HTML page', { status: 200, contentType: 'text/html', body: '<h1>login</h1>' }],
      ]) {
        await page.route('**/api/windows', (r) => r.fulfill(res));
        await page.evaluate(() => refresh());
        assert((await page.locator('#window-list .error-state').count()) === 1 && (await page.locator(row(a)).count()) === 1, `${what}: a notice, and the rows stay`);
        await page.unroute('**/api/windows');
        await page.evaluate(() => refresh());
        assert((await page.locator('#window-list .error-state').count()) === 0, 'and it recovers');
      }
      assert(await page.evaluate(() => window.kept.isConnected && window.kept.contains(document.activeElement)), 'the same row, still focused');
    });

    await check('names cannot become markup', async (openPage) => {
      const evil = `x" onmouseover="window.pwned=1" y='<img src=x onerror=window.pwned=1>`;
      const page = await openPage(DESK, {
        before: (p) => listed(p, (list) => list.map((w) => ({ ...w, title: evil, description: evil, name: evil, path: `/tmp/${evil}` }))),
      });
      await page.waitForSelector(row(a));
      assert((await page.textContent(`${row(a)} .window-title`)) === evil, 'shown as written');
      await page.evaluate(([s, i]) => openWindowSheet(s, i), [SESSION, a]);
      assert((await page.locator('[onmouseover], #window-sheet img, #window-list img').count()) === 0, 'no attribute or element came out of it');
      assert((await page.evaluate(() => escapeHtml(null) + escapeHtml('"\'<&>'))) === '&quot;&#39;&lt;&amp;&gt;', 'quotes are escaped');
      assert(!(await page.evaluate(() => window.pwned)), 'nothing ran');
    });

    await check('one poll, however many switches', async (openPage) => {
      const page = await openPage(PHONE);
      for (const i of [a, b, a, b]) await pick(page, i);
      let n = 0;
      page.on('request', (r) => { if (r.url().endsWith('/api/windows')) n++; });
      await page.waitForTimeout(6500);
      assert(n >= 1 && n <= 3, `${n} polls in 6.5 s`);
    });

    await check('a slow old answer never replaces a new one', async (openPage) => {
      const page = await openPage(DESK);
      await page.waitForSelector(row(a));
      let first = true;
      await page.route('**/api/windows', async (r) => {
        if (first) { first = false; await new Promise((x) => setTimeout(x, 700)); await r.fulfill({ json: [] }); } else await r.continue();
      });
      await page.evaluate(() => { const old = refresh(); return Promise.all([old, refresh()]); });
      assert((await page.locator(row(a)).count()) === 1, 'the list stays');
    });

    for (const [device, opts] of [['phone', PHONE], ['desktop', DESK]]) {
      await check(`switching leaves nothing behind (${device})`, async (openPage) => {
        const page = await openPage(opts);
        await pick(page, a);
        for (const what of ['openFiles()', 'openGrab()', 'openSettingsDrawer()', '(openFiles(), openCodeView("package.json", "package.json"))']) {
          const [from, to] = (await page.evaluate(() => currentIndex)) === a ? [a, b] : [b, a];
          await page.evaluate((x) => { (0, eval)(x); }, what);
          await page.waitForTimeout(150);
          await pick(page, to);
          await settled(page);
          assert((await layers(page)) === 'session', `after ${what} on ${from === a ? 'a' : 'b'} only the terminal is open`);
        }
        assert(await page.evaluate(() => document.getElementById('files-view').classList.contains('active') === false
          && document.getElementById('grab-overlay').hidden !== false), 'nothing of the old one is on screen');
      });
    }

    await check('the last tap wins', async (openPage) => {
      const page = await openPage(DESK);
      await page.evaluate(([s, x, y]) => { openSession(s, x, 'a'); openSession(s, y, 'b'); }, [SESSION, a, b]);
      await page.waitForFunction(() => !openInFlight);
      await page.waitForTimeout(600);
      assert(await openIs(page, b), 'the second terminal is the one open');
      await page.evaluate(([s, x, y]) => { pickWindow(s, x); pickWindow(s, y); pickWindow(s, x); }, [SESSION, a, b]);
      await page.waitForTimeout(900);
      assert(await openIs(page, a), 'also when picked in the list');
    });

    await check('the sidebar and the viewers share a wide screen', async (openPage) => {
      const page = await openPage(DESK);
      await pick(page, a);
      await page.evaluate(() => openFiles());
      await page.waitForTimeout(200);
      const hit = (sel) => page.evaluate((s) => {
        const el = document.querySelector(s);
        const r = el.getBoundingClientRect();
        const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return r.width > 0 && (el === at || el.contains(at));
      }, sel);
      assert(await hit('#files-view .btn-back'), 'the file browser\'s Back is not under the list');
      assert(await hit('#files-view .files-close'), 'and it can be closed');
      await page.evaluate(() => openCodeView('x.txt', 'x.txt'));
      assert(await page.evaluate(() => document.getElementById('fb-codeview').getBoundingClientRect().x >= 320), 'a viewer starts beside the list');
      await page.evaluate(() => closeCodeView());
      await page.click('.files-close');
      assert((await layers(page)) === 'session', 'Close leaves the files in one press');
      await page.evaluate(() => openSettingsDrawer());
      const card = await page.evaluate(() => { const r = document.querySelector('#settings-drawer .sheet-card').getBoundingClientRect(); return { top: r.top, bottom: innerHeight - r.bottom, x: r.x }; });
      assert(card.top > 20 && card.bottom > 20, 'a dialog floats instead of docking to the bottom');
    });

    await check('Escape closes the top layer only', async (openPage) => {
      const page = await openPage(DESK);
      await pick(page, a);
      await page.evaluate(() => { openFiles(); openCodeView('x.txt', 'x.txt'); });
      await page.evaluate(() => openAppearanceDrawer());
      for (const left of ['session,files,codeview', 'session,files', 'session', 'session']) {
        await page.keyboard.press('Escape');
        assert((await layers(page)) === left, `leaves ${left}`);
      }
      await page.evaluate(() => { window.said = null; confirmDialog('Sure?', 'Yes').then((v) => { window.said = v; }); });
      await page.keyboard.press('Escape');
      assert(await page.waitForFunction(() => window.said !== null, null, { timeout: 3000 }).then(() => page.evaluate(() => window.said === false), () => false), 'and a question is answered no');
    });

    await check('a question over an open sheet can be answered', async (openPage) => {
      const page = await openPage(PHONE);
      const inert = (sel) => page.evaluate((s) => !!document.querySelector(s).closest('[inert]'), sel);
      await page.evaluate(() => { openAppearanceDrawer(); window.said = null; confirmDialog('Sure?', 'Yes').then((v) => { window.said = v; }); });
      assert(await inert('#appearance-drawer .sheet-card') && !(await inert('#confirm-modal')), 'only the question is in reach');
      await page.tap('#confirm-modal [data-confirm="yes"]', { timeout: 2000 });
      await page.waitForFunction(() => window.said === true);
      assert(!(await inert('#appearance-drawer .sheet-card')) && await inert('#window-list'), 'then the sheet again, and nothing behind it');
      await page.evaluate(() => closeAppearanceDrawer());
      assert(await page.evaluate(() => !document.querySelector('[inert]')), 'and in the end everything');
    });

    await check('Back while the app closes the same layer itself', async (openPage) => {
      for (const [what, close, left] of [
        ['the terminal fails', () => { history.back(); failSessionOpen(new Error('gone')); }, ''],
        ['a sheet closes', () => { openAppearanceDrawer(); return new Promise((done) => { setTimeout(() => { history.back(); closeAppearanceDrawer(); done(); }, 300); }); }, 'session'],
      ]) {
        const page = await openPage(PHONE);
        await pick(page, a);
        await settled(page);
        await page.evaluate(() => { window.same = true; });
        await page.evaluate(close).catch(() => {}); // the page may be gone
        await page.waitForTimeout(700);
        assert(page.url().startsWith(url), `${what}: still in the app (${page.url()})`);
        if (!page.url().startsWith(url)) continue;
        await settled(page);
        assert(await page.evaluate(() => window.same === true) && (await layers(page)) === left, `${what}: one step back, without a reload (${await layers(page)})`);
        assert((await page.evaluate(() => (history.state && history.state.hbDepth) || 0)) === (left ? 1 : 0), `${what}: and history agrees`);
      }
    });

    await check('a frame does not get in the way of Back', async (openPage) => {
      // No service worker: it would answer for the frame, past the route below.
      const page = await openPage(PHONE, { init: () => { delete Navigator.prototype.serviceWorker; } });
      await pick(page, a);
      await page.route('**/api/preview/**', (r) => r.fulfill({ json: { url: '/preview/test/x.html' } }));
      await page.route('**/preview/test/**', (r) => r.fulfill({ contentType: 'text/html', body: '<a id="x" href="#x">x</a>' }));
      const link = () => page.frameLocator('#fb-htmlview-frame').locator('#x');
      const open = async () => { await page.evaluate(() => openHtmlView({ rel: 'x.html', name: 'x.html' })); await link().waitFor(); };
      const entries = () => page.evaluate(() => history.length);
      await page.evaluate(() => openFiles());
      await settled(page);
      for (let i = 0; i < 3; i++) {
        const was = await entries();
        await open();
        assert((await entries()) <= was + 1, `a page adds one step at most (${was}, ${await entries()})`);
        await page.evaluate(() => closeHtmlView());
        await settled(page);
        assert((await page.evaluate(() => history.state.hbDepth)) === 2, 'closing it takes that step back');
      }
      await open();
      await link().click();
      await page.waitForTimeout(200);
      await page.evaluate(() => closeHtmlView());
      await page.waitForFunction(() => histGoing === null && history.state.hbDepth === 2, null, { timeout: 5000 });
      await back(page);
      assert((await layers(page)) === 'session', 'nor do the links followed inside one');
    });

    await check('keys that do not get through', async (openPage) => {
      const page = await openPage(PHONE);
      await pick(page, a);
      await page.route(/\/api\/(action|key|macro)\//, (r) => r.abort());
      for (const [what, send] of [['a key', "sendAction('key-tab')"], ['a combination', "sendChord('C-r')"], ['a macro', 'sendMacro(0)']]) {
        // One message covers several lost keys: forget the one before.
        await page.evaluate(() => { document.querySelectorAll('.toast').forEach((t) => t.remove()); lastActionErrorAt = 0; });
        await page.evaluate(send);
        const said = await toast(page);
        assert(/failed/.test(said), `${what} that is lost is reported ("${said}")`);
      }
    });

    await check('keys arrive in the order they are tapped', async (openPage) => {
      const page = await openPage(PHONE);
      await pick(page, a);
      const landed = [];
      let slow = 400;
      await page.route(/\/api\/(action|key|macro)\//, async (r) => {
        const wait = slow;
        if (landed.length === 0) slow = 0; // the first takes longest
        await new Promise((f) => setTimeout(f, wait));
        landed.push(/key-(\w+)$/.exec(r.request().url())?.[1] || JSON.parse(r.request().postData()).seq);
        await r.fulfill({ json: { ok: true } });
      });
      await page.evaluate(() => { pressKey('down'); pressKey('down'); sendChord('C-r'); pressKey('enter'); });
      await page.waitForFunction(() => keysOut === 0);
      assert(landed.join() === 'down,down,C-r,enter', `Enter does not overtake the arrows (${landed.join()})`);
      // A key held down on a slow link does not go on after it is let go.
      slow = 300; landed.length = 0;
      await page.route(/\/api\/action\//, async (r) => { await new Promise((f) => setTimeout(f, 300)); landed.push('x'); await r.fulfill({ json: { ok: true } }); });
      await page.evaluate(() => startHoldKey('down'));
      await page.waitForTimeout(1500);
      const waiting = await page.evaluate(() => { stopHold(); return keysOut; });
      assert(waiting <= 2, `a held key leaves nothing piled up (${waiting} on their way)`);
    });

    await check('the list from the keyboard', async (openPage) => {
      const page = await openPage(DESK);
      await page.waitForSelector(row(a));
      await page.focus(`${row(a)} .window-info`);
      await page.waitForTimeout(3600);
      assert(await page.evaluate((s) => document.activeElement === document.querySelector(s), `${row(a)} .window-info`), 'a poll does not take the focus');
      await page.keyboard.press('Enter');
      await page.waitForFunction((i) => currentIndex === i && !openInFlight, a);
      assert(await page.evaluate((s) => document.querySelector(s).getAttribute('aria-current') === 'true', `${row(a)} .window-info`), 'Enter opens it');
      const order = await page.evaluate(() => Array.from(document.querySelectorAll('.swipe-container')).map((x) => Number(x.dataset.index)));
      // ttyd's frame keeps the keys that are typed in it, and takes them when it has loaded.
      const onPage = () => page.evaluate(async () => { if (termBackend !== 'native') { await new Promise((r) => setTimeout(r, 1200)); document.activeElement.blur(); } });
      await onPage();
      await page.keyboard.press('Alt+Shift+ArrowDown');
      const next = order[(order.indexOf(a) + 1) % order.length];
      await page.waitForFunction((i) => currentIndex === i && !openInFlight, next);
      assert(true, 'Alt+Shift+Down opens the next');
      const kept = await page.evaluate(() => {
        Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
        const box = document.createElement('textarea');
        document.body.append(box);
        const press = () => !box.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowUp', altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        box.value = 'two\nlines';
        const writing = press();
        box.value = '';
        const empty = press();
        box.remove();
        return [writing, empty];
      });
      assert(kept[0] === false && kept[1] === true, 'on a Mac it still selects a paragraph of a text being written');
      await page.waitForFunction(() => !openInFlight);
      await onPage();
      await page.keyboard.press('Alt+Shift+KeyN');
      assert(await isOpen(page, 'new-session-modal'), 'Alt+Shift+N asks for a new one');
    });

    await check('a new terminal opens by itself', async (openPage) => {
      const page = await openPage(PHONE);
      await page.evaluate(() => createSession());
      await page.fill('#new-session-name-input', 'shell-new');
      const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/api/session/'));
      await page.click('.new-session-btn[data-tool="shell"]');
      const { index } = await (await answered).json();
      made.add(index);
      await page.waitForFunction((i) => currentIndex === i && !openInFlight, index);
      assert((await page.textContent('#session-name')) === 'shell-new', 'named as asked');
      await page.waitForTimeout(3500);
      assert(await page.evaluate((i) => currentIndex === i, index), 'and it stays open');
      assert(!/Starting/.test(await toast(page)), 'the note about starting is gone');
      await kill(index);
    });

    await check('addresses', async (openPage) => {
      const page = await openPage(PHONE, {
        path: `/?s=${SESSION}&i=${b}`,
      });
      await page.waitForFunction((i) => currentIndex === i && !openInFlight, b);
      assert(true, 'a link opens its terminal without a service worker (plain http)');
      await pick(page, a);
      await settled(page);
      assert(new URL(page.url()).searchParams.get('i') === String(a), 'the address follows a switch');
      await back(page);
      await page.waitForFunction(() => !/[?&]s=/.test(location.search));
      assert(true, 'and names nothing on the list');
      const native = await page.evaluate(() => termBackend === 'native');
      let empty = 2;
      const early = await openPage(PHONE, {
        path: `/?s=${SESSION}&i=${b}`,
        before: async (p) => {
          await listed(p, (list) => (empty-- > 0 ? [] : list));
          // Only that answer says a server uses ttyd; without it the page takes the default.
          if (native) await p.route('**/api/hostname', () => {});
        },
      });
      await early.waitForFunction((i) => currentIndex === i && !openInFlight, b, { timeout: 15000 });
      assert(true, 'a link waits for an engine that is still starting, and not for the host name');
      const gone = await openPage(PHONE, { path: `/?s=${SESSION}&i=9999` });
      await gone.waitForTimeout(500);
      assert(/has ended/.test(await toast(gone)) && await gone.evaluate(() => currentSession === null && document.body.classList.contains('drawer-open')), 'a link to a closed one shows the list and says so');
    });

    await check('a link while the engine is busy', async (openPage) => {
      let empty = 1;
      const page = await openPage(PHONE, { path: `/?s=${SESSION}&i=${b}`, before: (p) => listed(p, (list) => (empty-- > 0 ? [] : list)) });
      const opened = await page.waitForFunction((i) => currentIndex === i && !openInFlight, b, { timeout: 8000 }).then(() => true, () => false);
      assert(opened, 'one empty list does not lose it: the next one opens the terminal');
    });

    await check('notices keep to themselves', async (openPage) => {
      const page = await openPage(PHONE);
      await pick(page, a);
      const css = () => page.evaluate(() => { const c = getComputedStyle(document.body); return [c.minHeight, c.padding, c.fontSize, c.textAlign, c.cursor].join(); });
      const before = await css();
      await page.evaluate(() => document.body.classList.add('size-away'));
      assert((await css()) === before, 'the size notice does not restyle the page');
      await page.evaluate(() => { document.body.classList.remove('size-away'); if (chatActive()) toggleChatView(); });
      const wide = await page.evaluate(() => { const n = document.getElementById('size-away-term'); const h = document.getElementById('terminal-native'); const x = h.clientHeight; n.hidden = false; n.textContent = 'Sized for another screen'; const r = n.getBoundingClientRect(); const out = { same: h.clientHeight === x, tall: r.height, on: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === n }; n.hidden = true; return out; });
      assert(wide.same && wide.tall >= 44 && wide.on, 'over the raw terminal it can be tapped, and moves nothing');
      const tops = () => page.evaluate(() => document.querySelector('.session-header').getBoundingClientRect().top);
      const at = await tops();
      await page.evaluate(() => { needKey = 'x'; const n = document.getElementById('need-banner'); n.hidden = false; needRow(); });
      const [top, h] = [await tops(), await page.evaluate(() => document.getElementById('need-banner').getBoundingClientRect().bottom)];
      assert(top >= h - 1 && top > at, 'the banner moves the header down instead of covering it');
      await page.evaluate(() => openGrab());
      assert(await page.evaluate(() => {
        const x = document.querySelector('#grab-overlay [aria-label="Close"], #grab-overlay [title="Close"]');
        const q = x.getBoundingClientRect();
        return x.contains(document.elementFromPoint(q.x + q.width / 2, q.y + q.height / 2));
      }), 'nor does it cover the buttons of the text view');
      await page.evaluate(() => { closeGrab(); hideNeed(); });
      assert((await tops()) === at, 'and gives the room back');
    });

    await check('the wheel over the raw terminal', async (openPage) => {
      const sent = []; // to the terminal, for a failure
      const t0 = Date.now();
      const page = await openPage(DESK, { before: (p) => p.on('websocket', (ws) => ws.on('framesent', (f) => sent.push(`${Date.now() - t0} ${JSON.stringify(String(f.payload)).slice(0, 80)}`))) });
      await pick(page, a);
      if (await page.evaluate(() => termBackend !== 'native')) { console.log('  • skipping — ttyd scrolls by itself'); return; }
      if (await page.evaluate(() => localScrollback)) { console.log('  • skipping — this engine scrolls in the browser'); return; }
      const text = () => page.evaluate(() => {
        const buf = nativeTerm.term.buffer.active;
        return Array.from({ length: nativeTerm.term.rows }, (_, i) => buf.getLine(buf.viewportY + i).translateToString(true)).join('\n').trimEnd();
      });
      // For a failure: what the page went by, what it asked for, what is drawn.
      const asked = [];
      page.on('response', (r) => { const m = /\/api\/action\/(.+)$/.exec(r.url()); if (m) asked.push(`${m[1]} ${r.status()}`); });
      const seen = async () => JSON.stringify(await page.evaluate(() => {
        const t = nativeTerm.term, b = t.buffer.active;
        return { index: currentIndex, buffer: b.type, rows: t.rows, mouse: t.modes.mouseTrackingMode, pane: nativeTerm.pane, inCopyMode, copyHeld, wheelTodo, wheelBusy, ws: nativeTerm.ws && nativeTerm.ws.readyState };
      })) + `\n    sent: ${sent.slice(0, 12).join(', ')}\n    asked: ${asked.join(', ')}\n    ${(await text()).split('\n').filter(Boolean).slice(-12).join('\n    ')}`;
      const until = async (re, yes = true) => { for (let i = 0; i < 40 && re.test(await text()) !== yes; i++) await page.waitForTimeout(100); return re.test(await text()) === yes; };
      await page.evaluate(() => { ntSend('seq 1 200; echo done\r'); });
      await until(/^done$/m);
      const box = await page.locator('#terminal-native').boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let i = 0; i < 10; i++) { await page.mouse.wheel(0, -120); await page.waitForTimeout(60); }
      const up = await until(/^done$/m, false);
      assert(up, `scrolls back through the output${up ? '' : `: ${await seen()}`}`);
      assert(!/seq 1 200/.test(await text()), 'and recalls no command');
      await page.evaluate(() => nativeTerm.term.focus());
      await page.keyboard.type('echo ty', { delay: 5 });
      await page.keyboard.type('ped', { delay: 60 });
      assert(await until(/echo typed$/), 'typing goes back to the live end and arrives whole');
      await page.keyboard.press('Enter');
      assert(await until(/^typed$/m), 'and runs');
      for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, -120); await page.waitForTimeout(100); }
      const again = await until(/^typed$/m, false);
      assert(again, `up again${again ? '' : `: ${await seen()}`}`);
      for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, 120); await page.waitForTimeout(100); }
      assert(await until(/^typed$/m) && !(await page.evaluate(() => inCopyMode)), 'and down to the live end, out of copy-mode');

      await page.evaluate(() => { nativeTerm.term.focus(); ntSend('cat -v\r'); });
      await page.waitForTimeout(300);
      for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, -120); await page.waitForTimeout(100); }
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
      await page.keyboard.type('seen');
      assert(await until(/^seen$/m), 'Escape goes back to the end, and is not passed on (an agent would stop)');
      await page.keyboard.press('Control+c');

      // A slow link: the steps are still on their way when something else happens.
      let late = 0;
      await page.route('**/line-up', async (r) => { late++; await new Promise((x) => setTimeout(x, 400)); await r.continue().catch(() => {}); });
      for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -120);
      await page.evaluate(() => nativeTerm.term.focus());
      await page.keyboard.type('echo late');
      assert(late > 0 && await until(/echo late$/), 'typing before the steps arrived still ends at the prompt');
      await page.waitForTimeout(700);
      assert(/echo late$/.test(await text()), 'and no late step scrolls away from it');
      await page.keyboard.press('Control+c');
      for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -240);
      await pick(page, b);
      const n = late;
      await page.waitForTimeout(900);
      assert(late === n && !(await page.evaluate(() => inCopyMode)), 'steps left over do not scroll the next terminal');
      await page.unroute('**/line-up');

      // Turning on at the top must not be paid back on the way down.
      await pick(page, a);
      for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, -480); await page.waitForTimeout(40); }
      let down = 0;
      const live = () => page.evaluate(() => ntSend('') || true).then(text).then((t) => /echo late/.test(t));
      while (down < 60 && !(await live())) { await page.mouse.wheel(0, 480); await page.waitForTimeout(60); down++; }
      await page.waitForTimeout(300);
      await api('POST', `/api/macro/${SESSION}/${a}`, { text: 'echo sh', submit: false });
      assert(await until(/echo sh$/), 'scrolled to the end, the terminal is live again');
    });

    await check('what was seen is not announced', async (openPage) => {
      let ring = false;
      const page = await openPage(DESK, {
        before: (p) => listed(p, (list) => list.map((w) => ({ ...w, hasBell: ring && w.index === a }))),
      });
      await pick(page, a);
      await page.evaluate(() => refresh());
      ring = true; // rings, and is left before the next poll
      await pick(page, b);
      await page.waitForTimeout(500);
      assert(await page.evaluate(() => document.getElementById('need-banner').hidden), 'a bell in the terminal just left stays quiet');
      ring = false;
      await page.evaluate(() => refresh());
      ring = true;
      await page.evaluate(() => refresh());
      assert(await page.evaluate(() => !document.getElementById('need-banner').hidden), 'a later one is announced');
    });

    await check('several terminals need you at once', async (openPage) => {
      const page = await openPage(PHONE);
      await pick(page, a);
      const seen = await page.evaluate(() => {
        const real = lastWindows, one = real.find((w) => w.session === currentSession && w.index === currentIndex);
        const w = (index, title, status, since) => ({ ...one, index, uid: `x${index}`, name: title, title, kind: 'agent', agent: 'claude', status, since, hasBell: false, ask: status === 'asking' ? { question: `May ${title}?`, options: [] } : null });
        const out = [];
        let was = [one, w(91, 'anna', 'working', 1), w(92, 'ben', 'working', 1), w(93, 'cleo', 'working', 1)];
        const step = (...now) => {
          const list = [one, ...now];
          lastWindows = list;
          noticeChanges(new Map(was.map((x) => [`${x.session}:${x.index}`, x])), list);
          was = list;
          const el = document.getElementById('need-banner');
          out.push(el.hidden ? '' : ['title', 'also'].map((k) => document.getElementById(`need-${k}`).textContent).join('|'));
        };
        step(w(91, 'anna', 'done', 2), w(92, 'ben', 'asking', 2), w(93, 'cleo', 'working', 1));
        step(w(91, 'anna', 'done', 2), w(92, 'ben', 'asking', 2), w(93, 'cleo', 'done', 3)); // news, the question stays
        step(w(91, 'anna', 'asking', 4), w(92, 'ben', 'asking', 2), w(93, 'cleo', 'working', 4)); // a newer question
        step(w(91, 'anna', 'working', 5), w(92, 'ben', 'asking', 2), w(93, 'cleo', 'working', 4)); // answered: the other one
        step(w(91, 'anna', 'working', 5), w(92, 'ben', 'working', 6), w(93, 'cleo', 'working', 4));
        lastWindows = real;
        return out;
      });
      assert(JSON.stringify(seen) === JSON.stringify(['ben|Also anna', 'ben|Also anna and 1 more', 'anna|Also ben', 'ben|', '']), `the banner names what waits, a question first (${JSON.stringify(seen)})`);
    });

    await check('copying from the screen', async (openPage) => {
      const page = await openPage(PHONE);
      await pick(page, a);
      let body = 'one\n\n two\n' + '\n'.repeat(60);
      await page.route('**/api/capture/**', (r) => r.fulfill({ contentType: 'text/plain', body }));
      await page.evaluate(() => openGrab());
      await page.waitForFunction(() => grabLines.length === 3);
      assert(true, 'the empty rows below the last line are left out');
      await page.keyboard.press('Escape');
      body = '\n'.repeat(60);
      await page.evaluate(() => openGrab());
      await page.waitForSelector('#grab-lines .empty-state');
      assert(true, 'an empty screen says so');
    });

    await check('files', async (openPage) => {
      const page = await openPage(DESK);
      await pick(page, a);
      await page.route('**/api/files/**', async (r) => {
        const u = new URL(r.request().url());
        const rel = u.searchParams.get('path') || '';
        if (!u.searchParams.get('root')) await new Promise((x) => setTimeout(x, 500));
        await r.fulfill({ json: { root: u.searchParams.get('root') || '/home/me', path: rel, parent: rel ? '' : null, truncated: false,
          entries: [{ name: rel ? 'deep.txt' : 'top.txt', type: 'file', size: 1, mtime: 1 }] } });
      });
      await page.evaluate(() => { openFiles(); fbRootPath = '/srv'; return loadFiles('sub'); });
      await page.waitForTimeout(700);
      assert(/deep\.txt/.test(await page.textContent('#files-list')), 'a slow answer for the first folder does not replace the second');
      await page.click('#files-list .file-row', { button: 'right' });
      assert(await isOpen(page, 'path-actions-modal'), 'a right click offers the path');
      await page.keyboard.press('Escape');
      await page.click('#files-list .file-more');
      assert(await isOpen(page, 'path-actions-modal'), 'so does the button on the row');
      await page.keyboard.press('Escape');
      const win = await page.evaluate(() => {
        fbRoot = 'C:\\Users\\me\\proj';
        const w = lastWindows.find((x) => x.session === fbSession && x.index === fbIndex);
        w.kind = 'shell';
        const out = [fbRel('src\\my app'), fbAbs('src/my app/a.txt'), fbQuote(fbAbs('src/my app/a.txt')), fbQuote(fbAbs('src/a.txt')), fbQuote(fbAbs('$x y'))];
        fbRoot = '/home/me';
        return out.concat(fbAbs('a\\b.txt'), fbQuote(fbAbs("it's here")), fbQuote(fbAbs('a.txt')));
      });
      assert(JSON.stringify(win) === JSON.stringify([
        'src/my app', 'C:\\Users\\me\\proj\\src\\my app\\a.txt', '"C:\\Users\\me\\proj\\src\\my app\\a.txt"', 'C:\\Users\\me\\proj\\src\\a.txt', "'C:\\Users\\me\\proj\\$x y'",
        '/home/me/a\\b.txt', "'/home/me/it'\\''s here'", '/home/me/a.txt',
      ]), `paths are written the way their machine does (${JSON.stringify(win)})`);
    });

    await check('a damaged image', async (openPage) => {
      const page = await openPage(DESK);
      await pick(page, a);
      let downloads = 0;
      page.on('download', () => { downloads++; });
      let status = 200;
      await page.route(/\/api\/files\/.*\/raw/, (r) => r.fulfill({ status, contentType: 'image/png', body: 'not a png' }));
      await page.evaluate(() => { openFiles(); openLightbox('x.png', 'x.png'); });
      await page.waitForSelector('.fb-lightbox-body .error-state');
      assert(/damaged/.test(await page.textContent('.fb-lightbox-body .error-state')) && !downloads, 'says so, and downloads nothing');
      await page.evaluate(() => closeLightbox());
      status = 413;
      await page.evaluate(() => openLightbox('x.png', 'x.png'));
      await page.waitForFunction(() => /Too large/.test(document.body.textContent) && !backStack.some((e) => e.name === 'lightbox'));
      assert(true, 'one over the limit is still downloaded');
    });

    await check('damaged boards and models', async (openPage) => {
      const page = await openPage(DESK);
      await pick(page, a);
      let body = '';
      await page.route(/\/api\/files\/.*\/raw/, (r) => r.fulfill({ contentType: 'text/plain', body }));
      await page.evaluate(() => openFiles());
      for (const [what, text] of [
        ['cut off', '(kicad_pcb (version 2'], ['empty', ''], ['not KiCad at all', 'PK\u0003\u0004'],
        ['whole, but not to KiCanvas', '(kicad_pcb (version 20221018) (layers (0 "F.Cu" signal)) (footprint 5 (at "x")))'],
      ]) {
        body = text;
        await page.evaluate(() => openViewer('x.kicad_pcb', 'x.kicad_pcb', 'ecad'));
        await page.waitForSelector('#fb-viewer .error-state', { timeout: 8000 });
        assert((await layers(page)) === 'session,files,viewer', `a board that is ${what} says so`);
        await page.click('#fb-viewer-source');
        await page.waitForFunction(() => backStack[backStack.length - 1].name === 'codeview');
        assert((await layers(page)) === 'session,files,codeview', 'and Source shows its text');
        await page.evaluate(() => closeCodeView());
        await settled(page);
      }
      body = 'v 0 0 0\nf 1 99 1000\n';
      await page.evaluate(() => openViewer('x.obj', 'x.obj', 'mesh'));
      await page.waitForSelector('#fb-viewer .error-state, #fb-viewer .viewer-error');
      assert(/damaged|not numbers|could not/i.test(await page.textContent('#fb-viewer-body')), 'a model with corners that do not exist says so');
      await page.evaluate(() => document.getElementById('fb-viewer-close').click());
      await settled(page);
      // A zip that holds nothing.
      await page.unroute(/\/api\/files\/.*\/raw/);
      await page.route(/\/api\/files\/.*\/raw/, (r) => r.fulfill({ contentType: 'model/3mf', body: Buffer.concat([Buffer.from('PK\x05\x06'), Buffer.alloc(18)]) }));
      await page.evaluate(() => openViewer('x.3mf', 'x.3mf', 'mesh'));
      await page.waitForSelector('#fb-viewer .error-state');
      const said = await page.textContent('#fb-viewer .error-state');
      assert(!/undefined|null|reading/.test(said), `and a damaged 3MF does not answer in code ("${said.trim()}")`);
    });

    await check('colours follow the agent', async (openPage) => {
      let agent = null;
      const page = await openPage(DESK, {
        before: (p) => listed(p, (list) => (agent ? list.map((w) => ({ ...w, kind: 'agent', agent, status: 'idle' })) : list)),
      });
      await pick(page, a);
      assert((await page.evaluate(() => agentTypeForWindow(currentSession, currentIndex))) === 'hub', 'a shell has the default');
      agent = 'gemini';
      await page.evaluate(() => refresh());
      assert((await page.evaluate(() => sessionAgent)) === 'gemini', 'gemini is noticed once it runs');
    });

    await check('notification settings', async (openPage) => {
      const asked = [];
      const page = await openPage(DESK, { before: async (p) => {
        p.on('request', (r) => { if (r.url().includes('/api/push/')) asked.push(r.url()); });
        await hostname(p, { push: false });
      } });
      await page.evaluate(() => openAppearanceDrawer());
      await page.waitForFunction(() => document.getElementById('push-state').textContent);
      const text = await page.textContent('#push-state');
      assert(text.length > 10, `says where it stands ("${text}")`);
      assert(asked.length === 0, `and a server without notifications is not asked for them (${asked.length} requests)`);
    });

    await check('notifications on, tested and off', async (openPage) => {
      const calls = [];
      const page = await openPage(DESK, {
        worker: true,
        // The browser's half, which needs a push service this test has not got.
        init: () => {
          let sub = null;
          const make = () => ({ endpoint: 'https://push.example/x', toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'a', auth: 'b' } }; }, unsubscribe: async () => { sub = null; return true; } });
          PushManager.prototype.subscribe = async () => {
            if (window.subscribeError) throw window.subscribeError;
            return (sub = make());
          };
          PushManager.prototype.getSubscription = async () => sub;
          let state = 'default';
          Object.defineProperty(Notification, 'permission', { get: () => state });
          Notification.requestPermission = async () => (state = window.answer || 'granted');
        },
        before: async (p) => {
          await hostname(p, { push: true });
          await p.route('**/api/push/**', (r) => {
            const u = new URL(r.request().url()).pathname.replace('/api/push/', '');
            calls.push(`${r.request().method()} ${u}`);
            return r.fulfill({ json: { ok: true, key: 'BAAA', id: '0123abcd', sent: 1, sessions: [], windows: [] } });
          });
        },
      });
      await page.evaluate(() => { window.answer = 'default'; openAppearanceDrawer(); });
      await page.click('#push-toggle');
      await page.waitForFunction(() => /not allowed/.test(document.getElementById('toast-container').textContent));
      assert(true, 'a refusal is said, not swallowed');
      await page.evaluate(() => { window.answer = 'granted'; window.subscribeError = new DOMException('Registration failed - push service error', 'AbortError'); });
      await page.click('#push-toggle');
      await page.waitForFunction(() => /brave:\/\/settings\/privacy/.test(document.getElementById('toast-container').textContent));
      assert(true, 'a push service error points at the Brave setting');
      await page.evaluate(() => { window.subscribeError = null; });
      await page.click('#push-toggle');
      await page.waitForSelector('#push-test:not([hidden])');
      assert(calls.includes('POST subscribe') && /Turn off/.test(await page.textContent('#push-toggle')), 'turned on from Settings, in a browser tab');
      await page.click('#push-test');
      await page.waitForFunction(() => /Test sent/.test(document.getElementById('toast-container').textContent));
      assert(calls.includes('POST test'), 'a test can be sent');
      await page.click('#push-toggle');
      await page.waitForSelector('#push-test', { state: 'hidden' });
      assert(calls.includes('DELETE subscribe/0123abcd'), 'and turned off again, on the server too');
    });

    await check('a window number used again', async (openPage) => {
      let set = (w) => w;
      const page = await openPage(DESK, {
        before: (p) => listed(p, (list) => list.map((w) => set({ ...w, uid: w.uid || `u${w.index}` })).filter(Boolean)),
      });
      await pick(page, a);
      await page.evaluate(() => openFiles());
      set = (w) => (w.index === a ? { ...w, index: 70 } : w);
      await page.evaluate(() => refresh());
      assert(await openIs(page, 70) && await page.evaluate(() => fbIndex === 70), 'the open terminal is followed to its new number');
      set = (w) => (w.index === a ? { ...w, index: 70, uid: 'another' } : w);
      await page.evaluate(() => refresh());
      assert(await page.evaluate(() => currentSession === null), 'a different one under the same number is not taken for it');
      await pick(page, b);
      set = () => null;
      await page.evaluate(() => refresh());
      assert(await page.evaluate(() => currentSession !== null), 'one empty answer (an engine starting) ends nothing');
      await page.evaluate(async () => { await refresh(); await refresh(); });
      assert(await page.evaluate(() => currentSession === null), 'three do');
    });

    await check('renumbered by tmux while the connection is lost', async (openPage) => {
      const c = await make('shell-r');
      const page = await openPage(DESK);
      await pick(page, c);
      if (await page.evaluate(() => localScrollback || termBackend !== 'native')) { console.log('  • skipping — only tmux gives a terminal another number'); return; }
      const uid = await page.evaluate(() => sessionUid);
      const say = (t) => page.evaluate(([x, n, text]) => fetch(`/api/paste/${x}/${n}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, submit: true }) }), [SESSION, c, t]);
      await say('tmux move-window -t 75');
      await page.waitForFunction((n) => fetch('/api/windows').then((r) => r.json()).then((l) => l.some((w) => w.index === 75 && w.uid === n)), uid, { timeout: 8000 });
      made.delete(c); made.add(75);
      await page.evaluate(() => nativeTerm.ws.close());
      await page.waitForFunction(() => currentIndex === 75 && nativeTerm.index === 75 && !nativeTerm.ended && ntOnline(), null, { timeout: 8000 });
      assert(await page.evaluate((u) => sessionUid === u && currentSession !== null, uid), 'it is still open, under its new number, and connected');
      assert(!/has ended/.test(await toast(page)), 'and nobody says it ended');
    });

    await check('five hundred terminals', async (openPage) => {
      let tick = 0;
      const page = await openPage(DESK, {
        before: (p) => p.route('**/api/windows', (r) => r.fulfill({ json: Array.from({ length: 500 }, (_, i) => ({
          session: 'many', index: i, name: `t${i}`, title: '', description: '', path: `/srv/p${i}`, watch: false, lastActivity: 1,
          kind: i % 2 ? 'agent' : 'shell', agent: i % 2 ? 'claude' : null, status: i % 2 ? 'idle' : 'shell', detail: i === 7 ? `step ${tick}` : '', ask: null, since: 0,
        })) })),
      });
      await page.waitForFunction(() => document.querySelectorAll('.swipe-container').length === 500);
      const out = await page.evaluate(async () => {
        const list = document.getElementById('window-list');
        const seen = [];
        const o = new MutationObserver((m) => seen.push(...m));
        o.observe(list, { childList: true, subtree: true, attributes: true, characterData: true });
        const t = performance.now();
        await refresh();
        const same = performance.now() - t;
        const quiet = seen.length + o.takeRecords().length;
        renderWindows(lastWindows.slice(1));
        await 0;
        const nodes = seen.concat(o.takeRecords()).filter((m) => m.type === 'childList' && m.target === list).length;
        return { same, quiet, nodes };
      });
      assert(out.quiet === 0, `a poll that brings nothing new touches nothing (${out.quiet} changes, ${out.same.toFixed(0)} ms with the request)`);
      assert(out.nodes === 1, `one closed terminal removes one row (${out.nodes} changes)`);
    });
  } finally {
    for (const i of Array.from(made).sort((x, y) => y - x)) await kill(i).catch(() => {});
  }
}

module.exports = { runShellChecks };

if (require.main === module) {
  (async () => {
    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    let bad = 0;
    await runShellChecks({
      browser,
      url: process.env.URL || 'http://localhost:7682',
      only: process.argv[2] || '',
      assert: (ok, msg) => { if (!ok) bad++; console.log(`  ${ok ? '✓' : '✗'} ${msg}`); },
    });
    await browser.close();
    console.log(bad ? `\n${bad} failed` : '\nAll passed');
    process.exit(bad ? 1 : 0);
  })();
}
