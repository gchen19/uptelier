#!/usr/bin/env node
// Smoke test for uptelier. Verifies: list renders, hostname is loaded,
// the + button opens the new-session modal and POSTs to create a tmux
// window, the kill flow (swipe → Kill → confirm modal → DELETE) tears
// it down, PWA install criteria are met (manifest parseable, service
// worker active, offline.html reachable), swipe-to-delete reveals the
// Kill button, and the session view brings up a working terminal —
// the first-party xterm.js + PTY socket on the native backend, or the
// proxied ttyd iframe on the legacy backend (whichever the server runs).
//
// Usage: URL=http://localhost:7682 node scripts/e2e.js
// Exits 0 on success, 1 on any failed assertion.

const { chromium, devices } = require('playwright');
const { waitForNativeTerminal, readTerminalBuffer } = require('./lib/harness');
const { runShellChecks } = require('./lib/shell-checks');
const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const pExecFile = promisify(execFile);

const URL = process.env.URL || 'http://localhost:7682';
const DEVICE = process.env.DEVICE || 'iPhone 14 Pro';
const KEY_TEST_SESSION = process.env.KEY_TEST_SESSION || 'claude-hub';

async function tmux(...args) {
  const { stdout } = await pExecFile('tmux', args);
  return stdout.trim();
}

// Every throwaway window runs the fixture shell instead of whatever login shell
// the developer happens to have (#125): an explicit two-character prompt so a
// captured line can't wrap at 80 columns, and completion disabled so a chord
// can't leave readline sitting at a "Display all 2528 possibilities?" prompt
// that eats the next assertion's keys. See scripts/lib/fixture-shell.sh — the
// pane IS the assertion surface here, so it has to be the same pane everywhere.
const FIXTURE_SHELL = path.join(__dirname, 'lib', 'fixture-shell.sh');

async function newFixtureWindow(session, name, cwd) {
  const args = ['new-window', '-t', session, '-n', name, '-d'];
  if (cwd) args.push('-c', cwd);
  args.push(FIXTURE_SHELL);
  return tmux(...args);
}

let failures = 0;
function assert(cond, msg) {
  if (cond) {
    console.log(`  ✓ ${msg}`);
  } else {
    console.error(`  ✗ ${msg}`);
    failures += 1;
  }
}

async function main() {
  const browser = await chromium.launch();
  const context = await browser.newContext({ ...devices[DEVICE] });
  // Best-effort: lets the grab copy test read the clipboard back. Over plain
  // http (non-secure context) the read is usually still blocked, so the copy
  // path is primarily verified via its toast — this just enables the bonus
  // assertion where the browser allows it.
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
  const page = await context.newPage();
  page.on('pageerror', (err) => {
    console.error(`[pageerror] ${err.message}`);
    failures += 1;
  });

  console.log(`→ ${URL}  (${DEVICE})`);
  // Note: 'load' rather than 'networkidle' because the SSE live-reload
  // EventSource keeps the network connection open indefinitely.
  await page.goto(URL, { waitUntil: 'load' });

  // --- list view ---
  console.log('\nlist-view');
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#window-list');
      return el && !el.textContent.includes('Loading');
    },
    { timeout: 5000 },
  );

  const titleText = await page.locator('#list-view .header h1').textContent();
  assert(titleText && titleText.length > 0, `header populated (got "${titleText}")`);

  // --- create-session via + button ---
  // Regression guard: the + button must open the in-app modal (not
  // window.prompt/confirm — Brave on iOS blocks both), name input must
  // accept text, and the "Shell" tool button must fire POST /api/session and
  // create a tmux window. Picks the shell tool so the new window doesn't
  // launch `claude` and leak a process. Cleans up via the UI kill flow
  // below, with a raw `tmux kill-window` fallback in finally.
  console.log('\ncreate-session');
  const newWinName = `e2e-create-${process.pid}-${Date.now()}`;

  let createdIdx = null;
  let killedViaUI = false;
  try {
    const plusBtn = page.locator('button.btn-header[title="New terminal"]');
    assert((await plusBtn.count()) === 1, '+ button is present in list header');

    await plusBtn.click();
    const modal = page.locator('#new-session-modal');
    await modal.waitFor({ state: 'visible', timeout: 2000 });
    assert(await modal.evaluate((el) => el.classList.contains('open')), 'modal opens after + tap');

    await page.locator('#new-session-name-input').fill(newWinName);

    const responsePromise = page.waitForResponse(
      (r) => r.url().endsWith('/api/session/claude-hub') && r.request().method() === 'POST',
      { timeout: 5000 },
    );
    await page.locator('.new-session-btn[data-tool="shell"]').click();
    const response = await responsePromise;
    assert(response.ok(), `POST /api/session/claude-hub returned ${response.status()}`);
    const body = await response.json().catch(() => ({}));
    assert(body && body.ok === true, `response body has ok:true (got ${JSON.stringify(body)})`);

    // Confirm the modal closes after submit.
    await modal.waitFor({ state: 'hidden', timeout: 2000 });
    assert(true, 'modal closes after submit');

    const listing = await tmux('list-windows', '-t', 'claude-hub', '-F', '#I #W').catch(() => '');
    const created = listing.split('\n').find((l) => l.endsWith(' ' + newWinName));
    assert(!!created, `new tmux window "${newWinName}" exists in claude-hub`);
    if (created) createdIdx = created.split(' ')[0];
  } catch (err) {
    console.error(`  ✗ create-session errored: ${err.message}`);
    failures += 1;
  }

  // --- kill via UI (exercises confirmDialog + DELETE /api/session) ---
  // Reuses the throwaway window from create-session so we don't have to set
  // up a second one. Verifies: swipe reveals Kill button, Kill button opens
  // the confirm modal, Cancel keeps the window alive, the danger button
  // fires DELETE and the window is gone.
  if (createdIdx) {
    console.log('\nkill-window (via UI)');
    try {
      // Wait until the new card has rendered (the in-page refresh() after
      // submit is async). Match the card by data-index.
      const cardSel = `.swipe-container[data-session="claude-hub"][data-index="${createdIdx}"]`;
      await page.waitForSelector(cardSel, { state: 'attached', timeout: 5000 });
      const cardContainer = page.locator(cardSel);
      // A new terminal opens by itself; the list is a drawer over it now.
      await page.waitForFunction((i) => currentIndex === i && !openInFlight, Number(createdIdx), { timeout: 8000 });
      assert(true, 'the new terminal opens by itself');
      await page.evaluate(() => openDrawer());
      await page.waitForTimeout(300);

      // Reveal the kill button (use the same programmatic swipe the
      // existing swipe-to-delete test uses — synthetic touch on the
      // iPhone-emulated viewport is flaky).
      await cardContainer.evaluate((container) => {
        const card = container.querySelector('.window-card');
        card.style.transition = 'none';
        card.style.transform = 'translateX(-80px)';
        container.classList.add('swiped-kill');
      });
      await page.waitForTimeout(100);
      const killBtn = cardContainer.locator('.btn-kill');
      assert(await killBtn.isVisible(), 'Kill button revealed after swipe (throwaway card)');

      // Regression: dispatch a synthetic touch tap on the kill button. The
      // container's touchend handler must NOT remove .swiped-kill, otherwise
      // .btn-kill goes visibility:hidden before iOS WebKit's synthesized
      // click fires and the click is suppressed.
      await cardContainer.evaluate((container) => {
        const target = container.querySelector('.btn-kill');
        const fire = (type) => {
          const touch = new Touch({
            identifier: 0, target,
            clientX: target.getBoundingClientRect().x + 10,
            clientY: target.getBoundingClientRect().y + 10,
          });
          target.dispatchEvent(new TouchEvent(type, {
            cancelable: true, bubbles: true,
            touches: type === 'touchend' ? [] : [touch],
            targetTouches: type === 'touchend' ? [] : [touch],
            changedTouches: [touch],
          }));
        };
        fire('touchstart');
        fire('touchend');
      });
      assert(
        await cardContainer.evaluate((c) => c.classList.contains('swiped-kill')),
        'tap touch on Kill button keeps .swiped-kill state (regression: iOS Brave kill-after-swipe)',
      );

      // Click Kill, expect the confirm modal to appear.
      await killBtn.click();
      const confirmModal = page.locator('#confirm-modal');
      await confirmModal.waitFor({ state: 'visible', timeout: 2000 });
      assert(true, 'confirm modal opens after Kill tap');
      const msg = await page.locator('#confirm-modal-message').textContent();
      assert((msg || '').startsWith(`Close “${newWinName}”?`), `confirm message shows target (got "${msg}")`);

      // Cancel first — verify the window survives.
      await page.locator('#confirm-modal [data-confirm="no"]').click();
      await confirmModal.waitFor({ state: 'hidden', timeout: 2000 });
      const afterCancel = await tmux('list-windows', '-t', 'claude-hub', '-F', '#I #W').catch(() => '');
      assert(
        afterCancel.split('\n').some((l) => l.endsWith(' ' + newWinName)),
        'window still alive after Cancel',
      );

      // Reveal again (the cancel re-rendered the list; pick up the new node).
      const cardContainer2 = page.locator(cardSel);
      await cardContainer2.evaluate((container) => {
        const card = container.querySelector('.window-card');
        card.style.transition = 'none';
        card.style.transform = 'translateX(-80px)';
        container.classList.add('swiped-kill');
      });
      await page.waitForTimeout(100);
      await cardContainer2.locator('.btn-kill').click();
      await confirmModal.waitFor({ state: 'visible', timeout: 2000 });

      // Confirm — expect DELETE to fire.
      const delResponse = page.waitForResponse(
        (r) => r.url().includes(`/api/session/claude-hub/${createdIdx}`) && r.request().method() === 'DELETE',
        { timeout: 5000 },
      );
      await page.locator('#confirm-modal [data-confirm="yes"]').click();
      const del = await delResponse;
      assert(del.ok(), `DELETE /api/session/claude-hub/${createdIdx} returned ${del.status()}`);
      await confirmModal.waitFor({ state: 'hidden', timeout: 2000 });

      // Verify the window is gone via tmux (give send-keys a beat to settle).
      await page.waitForTimeout(200);
      const afterKill = await tmux('list-windows', '-t', 'claude-hub', '-F', '#I #W').catch(() => '');
      assert(
        !afterKill.split('\n').some((l) => l.endsWith(' ' + newWinName)),
        'window removed after confirm Kill',
      );
      killedViaUI = true;
    } catch (err) {
      console.error(`  ✗ kill-window errored: ${err.message}`);
      failures += 1;
    } finally {
      if (!killedViaUI && createdIdx) {
        await tmux('kill-window', '-t', `claude-hub:${createdIdx}`).catch(() => {});
      }
    }
  }

  // Settle in case the in-page refresh() re-rendered with the throwaway card
  // still visible — the next /api/windows poll picks up the kill-window.
  await page.waitForTimeout(300);

  // --- The icon's color: chosen in Settings, on the page and in the manifest ---
  console.log('\nicon color');
  const iconColorWas = await page.evaluate(async () => (await (await fetch('/api/icon-color')).json()).color);
  try {
    await page.evaluate(() => openAppearanceDrawer());
    await page.click('[data-icon-color="teal"]');
    await page.waitForSelector('[data-icon-color="teal"][aria-pressed="true"]');
    const shown = await page.evaluate(async () => ({
      links: [...document.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')].map((l) => l.getAttribute('href')),
      mark: getComputedStyle(document.querySelector('.mark-u')).fill,
      served: await (await fetch('/')).text(),
      manifest: await (await fetch('/manifest.webmanifest')).json(),
    }));
    assert(shown.links.length === 4 && shown.links.every((h) => h.startsWith('/icons/teal/')), `the tab's icons are teal (got ${shown.links.join(', ')})`);
    assert(['rgb(12, 106, 112)', 'rgb(37, 154, 161)'].includes(shown.mark), `the mark above the list is teal (got ${shown.mark})`);
    assert(shown.served.includes('href="/icons/teal/icon-180.png"'), 'the page is served with it');
    assert(shown.manifest.icons.every((i) => i.src.startsWith('/icons/teal/')), 'the manifest names it');
  } catch (err) {
    console.error(`  ✗ icon color errored: ${err.message}`);
    failures += 1;
  } finally {
    await page.evaluate(async (id) => { await setIconColor(id); closeAppearanceDrawer(); }, iconColorWas).catch(() => {});
  }

  // --- PWA install criteria ---
  // Manifest reachable + parseable + has the keys the install prompt
  // checks (name, start_url, display, icons[192], icons[512]); service
  // worker registered with scope "/"; offline.html present + non-empty.
  // These are the conditions Chrome's install-prompt heuristic and iOS
  // Add-to-Home-Screen depend on.
  console.log('\npwa');
  try {
    const manifestResp = await page.evaluate(async () => {
      const r = await fetch('/manifest.webmanifest');
      return { ok: r.ok, status: r.status, contentType: r.headers.get('content-type'), body: await r.text() };
    });
    assert(manifestResp.ok, `manifest.webmanifest returns 200 (got ${manifestResp.status})`);
    assert(
      /application\/manifest\+json/.test(manifestResp.contentType || ''),
      `manifest content-type is application/manifest+json (got "${manifestResp.contentType}")`,
    );
    const manifest = JSON.parse(manifestResp.body);
    assert(manifest.name === 'Uptelier', `manifest.name === "Uptelier" (got "${manifest.name}")`);
    assert(manifest.start_url === '/', `manifest.start_url === "/"`);
    assert(manifest.display === 'standalone', `manifest.display === "standalone"`);
    // "any", not "portrait" (#124): the manifest field is a hard lock Android
    // honours and no viewer overlay could lift, so portrait is re-imposed at
    // runtime instead — see the screen.orientation assertions below.
    assert(manifest.orientation === 'any', `manifest.orientation === "any" (got "${manifest.orientation}")`);
    assert(
      (manifest.icons || []).some((i) => i.sizes === '192x192'),
      'manifest has a 192x192 icon',
    );
    assert(
      (manifest.icons || []).some((i) => i.sizes === '512x512' && i.purpose === 'maskable'),
      'manifest has a 512x512 maskable icon',
    );

    // Wait for SW registration. window.load → register fires; ready resolves
    // when an active SW controls the scope.
    const swReady = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return null;
      const reg = await navigator.serviceWorker.ready;
      return { scope: reg.scope, active: !!reg.active };
    });
    assert(swReady && swReady.active, 'service worker becomes active');
    assert(swReady && /\/$/.test(swReady.scope), `service worker scope is "/" (got "${swReady && swReady.scope}")`);

    const offline = await page.evaluate(async () => {
      const r = await fetch('/offline.html');
      return { ok: r.ok, len: (await r.text()).length };
    });
    assert(offline.ok && offline.len > 100, `offline.html reachable and non-empty (${offline.len} bytes)`);
  } catch (err) {
    console.error(`  ✗ pwa errored: ${err.message}`);
    failures += 1;
  }

  // --- accessibility (#55) ---
  await runA11yTests(page);

  // --- UI polish (#57) ---
  await runPolishTests(page);

  // --- landscape for viewer overlays (#124) ---
  await runViewerLandscapeTests(page);

  const cardCount = await page.locator('.swipe-container').count();
  console.log(`  • ${cardCount} session card(s) visible`);

  if (cardCount === 0) {
    // Two different placeholders since #57: "no sessions" is .empty-state,
    // "the server is unreachable" is .error-state. Either is a valid no-card
    // render; the point here is only that *something* explains the blank list.
    const empty = await page.locator('#window-list .empty-state, #window-list .error-state').first().textContent();
    assert(/No active|Could not/.test(empty || ''), 'empty or error state rendered');
    console.log('\nNo active sessions — skipping swipe/iframe assertions.');
    await browser.close();
    if (failures) process.exit(1);
    console.log('\nAll assertions passed.');
    return;
  }

  // --- Back from a list-view overlay (#53) ---
  // The issue's headline case, at the shallowest possible depth: one drawer open
  // over the list. Back has to close the drawer; before the back-stack it walked
  // straight out of the PWA.
  console.log('\nback-navigation (list view)');
  try {
    await page.evaluate(() => { window.__hbBackMarker = 'alive'; });
    await page.locator('button.btn-header[title="Settings"]').click();
    await page.waitForFunction(
      () => document.getElementById('appearance-drawer').classList.contains('open'),
      { timeout: 3000 },
    );
    assert(
      await page.evaluate(() => backStack.length === 1 && backStack[0].name === 'appearance'),
      'the appearance drawer registers a back-stack entry when opened',
    );
    await page.goBack();
    await page.waitForFunction(
      () => !document.getElementById('appearance-drawer').classList.contains('open'),
      { timeout: 3000 },
    );
    assert(true, 'Back closes the appearance drawer instead of leaving the app');
    assert(await page.evaluate(() => window.__hbBackMarker === 'alive'),
      'the document was not navigated — the PWA was not exited');
    assert(await page.evaluate(() => backStack.length === 0),
      'the drawer unregistered itself, leaving the list view at back-stack depth 0');
  } catch (err) {
    console.error(`  ✗ list-view back-navigation errored: ${err.message}`);
    failures += 1;
  }

  // --- action feedback (#50) ---
  // Two silent-failure regressions:
  //  1. #toast-container used to live inside #session-view, which `.view`
  //     display-toggles — so every toast raised from the list view mounted into
  //     a hidden node and was never seen. It must be a body-root child, and a
  //     toast raised while the list is showing must actually have a box.
  //  2. killWindow() used to fire-and-forget its DELETE. Here the DELETE is
  //     failed at the network layer (no real window is killed), so this asserts
  //     the *feedback*, not the kill.
  console.log('\naction-feedback');
  try {
    const containerPlacement = await page.evaluate(() => {
      const el = document.getElementById('toast-container');
      if (!el) return { present: false };
      return {
        present: true,
        atBodyRoot: el.parentElement === document.body,
        inAView: !!el.closest('.view'),
        display: getComputedStyle(el).display,
      };
    });
    assert(containerPlacement.present, '#toast-container exists');
    assert(containerPlacement.atBodyRoot, 'toast container is a direct child of <body>');
    assert(!containerPlacement.inAView, 'toast container is not nested inside a display-toggled .view');
    assert(
      containerPlacement.display !== 'none',
      `toast container is displayed while the list view is active (got "${containerPlacement.display}")`,
    );

    await page.evaluate(() => showToast('e2e list-view toast', { ttl: 8000 }));
    const listToast = page.locator('#toast-container .toast', { hasText: 'e2e list-view toast' });
    await listToast.waitFor({ state: 'visible', timeout: 2000 });
    const toastBox = await listToast.boundingBox();
    assert(
      toastBox && toastBox.width > 0 && toastBox.height > 0,
      `toast raised from list-view context is on screen (box ${JSON.stringify(toastBox)})`,
    );
    await page.evaluate(() => { document.getElementById('toast-container').innerHTML = ''; });

    // Force the kill DELETE to fail and assert the user is told.
    await page.route('**/api/session/**', (route) => {
      if (route.request().method() === 'DELETE') {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'e2e forced kill failure' }),
        });
      }
      return route.continue();
    });
    try {
      const victim = page.locator('.swipe-container').first();
      const victimKey = await victim.evaluate((container) => {
        const card = container.querySelector('.window-card');
        card.style.transition = 'none';
        card.style.transform = 'translateX(-80px)';
        container.classList.add('swiped-kill');
        return `${container.dataset.session}:${container.dataset.index}`;
      });
      await page.waitForTimeout(100);
      await victim.locator('.btn-kill').click();
      const confirmModal = page.locator('#confirm-modal');
      await confirmModal.waitFor({ state: 'visible', timeout: 2000 });
      await page.locator('#confirm-modal [data-confirm="yes"]').click();

      const errToast = page.locator('#toast-container .toast-error');
      await errToast.waitFor({ state: 'visible', timeout: 3000 });
      const errText = await errToast.textContent();
      assert(
        /e2e forced kill failure/.test(errText || ''),
        `failed kill surfaces an error toast with the server reason (got "${errText}")`,
      );

      // The card must survive a failed kill (optimistic removal is success-only).
      await page.waitForTimeout(300);
      const stillListed = await page.evaluate(
        (key) => Array.from(document.querySelectorAll('.swipe-container'))
          .some((c) => `${c.dataset.session}:${c.dataset.index}` === key),
        victimKey,
      );
      assert(stillListed, `card ${victimKey} still listed after a failed kill`);
    } finally {
      await page.unroute('**/api/session/**');
      // Clear the toast + any swipe state so the tests below start clean.
      await page.evaluate(() => {
        document.getElementById('toast-container').innerHTML = '';
        document.querySelectorAll('.swipe-container.swiped-kill').forEach((c) => {
          c.classList.remove('swiped-kill');
          const card = c.querySelector('.window-card');
          if (card) card.style.transform = '';
        });
      });
    }
  } catch (err) {
    console.error(`  ✗ action-feedback errored: ${err.message}`);
    failures += 1;
  }

  // --- swipe-to-delete ---
  console.log('\nswipe-to-delete');
  const first = page.locator('.swipe-container').first();
  const killBtn = first.locator('.btn-kill');
  await first.evaluate((container) => {
    const card = container.querySelector('.window-card');
    card.style.transition = 'none';
    card.style.transform = 'translateX(-80px)';
    container.classList.add('swiped-kill');
  });
  await page.waitForTimeout(100);
  assert(await killBtn.isVisible(), 'Kill button revealed after swipe');

  // Reset swipe so the click below opens the session instead of triggering kill.
  await first.evaluate((container) => {
    const card = container.querySelector('.window-card');
    card.style.transform = '';
    container.classList.remove('swiped-kill');
  });

  // --- session view ---
  // Backend-aware: the server reports its terminal backend via /api/hostname,
  // which the client exposes as the `termBackend` page global. The native path
  // (UPTELIER_TERM=native) renders xterm.js first-party into #terminal-native
  // over a PTY WebSocket; the legacy ttyd path renders an iframe proxied at
  // /term/PORT. CI exercises both (scripts/ci-e2e.sh loops the backends).
  console.log('\nsession-view');
  await first.locator('.window-card').click();
  await page.waitForSelector('#session-view.active', { timeout: 5000 });
  assert(true, 'session-view became active');

  const backend = await page.evaluate(() =>
    typeof termBackend !== 'undefined' ? termBackend : 'ttyd',
  );
  console.log(`  • backend: ${backend}`);

  if (backend === 'native') {
    // First-party xterm: assert the mount, a live PTY socket, and that the
    // cell buffer is actually populated (the WebGL canvas itself can't be
    // pixel-asserted headless — read the buffer model instead).
    try {
      await waitForNativeTerminal(page, { timeout: 10000 });
      assert(true, 'native xterm mounted with an open PTY socket');
      const wsOpen = await page.evaluate(
        () => typeof nativeTerm !== 'undefined' && !!nativeTerm.ws && nativeTerm.ws.readyState === 1,
      );
      assert(wsOpen, 'native PTY WebSocket is OPEN');
      const buf = await readTerminalBuffer(page, { rows: 0 });
      assert(typeof buf === 'string', 'xterm buffer is readable via the cell model');
      // C: copy/paste + scroll interactions against the real xterm.
      await runNativeInteractionTests(page);
    } catch (err) {
      console.error(`  ✗ native terminal did not come up: ${err.message}`);
      failures += 1;
    }
  } else {
    // The iframe src is set only after POST /api/terminal spawns ttyd and
    // waitForTtyd() confirms it's serveable, so wait for it rather than racing
    // an instant read.
    let frameSrc = null;
    try {
      await page.waitForFunction(
        () => {
          const src = document.getElementById('terminal-frame').getAttribute('src');
          return src && /^\/term\/\d+\//.test(src);
        },
        { timeout: 8000 },
      );
      frameSrc = await page.locator('#terminal-frame').getAttribute('src');
    } catch (_) {
      frameSrc = await page.locator('#terminal-frame').getAttribute('src');
    }
    assert(/^\/term\/\d+\//.test(frameSrc || ''), `iframe src points at proxy (got "${frameSrc}")`);
    // Give ttyd a chance to load inside the iframe.
    await page.waitForTimeout(1500);
    const xtermPresent = await page.frameLocator('#terminal-frame').locator('.xterm, body').count();
    assert(xtermPresent > 0, 'iframe document loaded');
  }

  // --- files view (in-browser DOM wiring smoke test) ---
  // The open session is the bootstrap shell window (cwd = $HOME); tapping 📁
  // lists it. Verifies the entry button, view toggle, listing render, and the
  // back-to-terminal close path are all wired correctly.
  console.log('\nfiles-view (browser)');
  await page.locator('.btn-files').click();
  await page.waitForSelector('#files-view.active', { timeout: 5000 });
  assert(true, 'files-view became active');
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#files-list');
      return el && !el.textContent.includes('Loading');
    },
    { timeout: 8000 },
  );
  const filesRendered = await page.evaluate(() => {
    const el = document.querySelector('#files-list');
    return el.querySelector('.file-row') !== null || el.querySelector('.empty-state') !== null;
  });
  assert(filesRendered, 'files-list rendered rows or an empty/error state');
  const crumbCount = await page.locator('#files-breadcrumb .crumb').count();
  assert(crumbCount >= 1, `breadcrumb shows at least the root segment (got ${crumbCount})`);
  // #55: the crumbs are the primary "go up a level" control and were ~22px tall.
  const crumbBox = await page.locator('#files-breadcrumb .crumb').first().boundingBox();
  assert(
    !!crumbBox && crumbBox.height >= 44,
    `breadcrumb segment meets the 44px touch target (got ${crumbBox && Math.round(crumbBox.height)}px)`,
  );

  // 3D model viewer module loads: dynamic import() proves the importmap resolves
  // `three` + `three/addons/` and the vendored module evaluates.
  const modelViewerExports = await page.evaluate(async () => {
    try {
      const mod = await import('/vendor/modelviewer.js');
      return { mount: typeof mod.mount, parse: typeof mod.parseModel, formats: mod.supportedFormats() };
    } catch (err) {
      return { error: (err && err.message) || String(err) };
    }
  });
  assert(modelViewerExports.mount === 'function' && modelViewerExports.parse === 'function',
    `3D viewer module imports and exports mount() + parseModel() (got ${JSON.stringify(modelViewerExports)})`);
  // The advertised format list is what lib/filebrowser.js routes here (#47);
  // a format in one and not the other means either a black canvas or a file that
  // downloads when it should have opened.
  assert(
    JSON.stringify((modelViewerExports.formats || []).slice().sort())
      === JSON.stringify(['3mf', 'glb', 'gltf', 'obj', 'ply', 'stl']),
    `viewer advertises exactly stl/obj/ply/3mf/glb/gltf (got ${JSON.stringify(modelViewerExports.formats)})`,
  );
  // Every viewer that is a module runs in one overlay, and every kind the server
  // names has a module there. e2e/viewers-e2e.js opens them all.
  const viewerHost = await page.evaluate(async () => {
    const { VIEWERS } = await import('/viewers/registry.js');
    return {
      parts: ['', '-body', '-tools', '-source', '-ask'].every((p) => !!document.getElementById('fb-viewer' + p)),
      kinds: Object.keys(VIEWERS),
    };
  });
  assert(viewerHost.parts, '#fb-viewer overlay (body, toolbar, Source and Ask) present in the DOM');
  const unknown = Object.keys(require('../lib/viewer-types').VIEWERS).filter((k) => !viewerHost.kinds.includes(k));
  assert(unknown.length === 0, `every viewer kind of the server has a module (without: ${unknown.join(', ') || 'none'})`);

  // The Source button hands the viewer's back-stack entry to the code viewer
  // rather than closing and re-opening (#47). Asserted on the registry because
  // the bug it fixes is invisible in the DOM until a stray popstate lands: as
  // popOverlay + pushOverlay, the *depth* momentarily changed while a
  // history.back() was in flight, and the late traversal closed the code viewer
  // the instant it opened — which is how the KiCad viewer's Source button shipped in #123.
  // replaceOverlay must therefore keep the depth constant, and a following
  // pushOverlay of the same name must find it already registered. Seeded
  // directly so no real history entry is created or consumed here.
  const overlaySwap = await page.evaluate(() => {
    const saved = backStack.slice();
    backStack.length = 0;
    backStack.push({ name: 'x-from', close: () => {} });
    replaceOverlay('x-from', 'x-to', () => {});
    const afterSwap = { depth: backStack.length, names: backStack.map((e) => e.name) };
    pushOverlay('x-to', () => {}); // the open() that follows the swap
    const afterReopen = backStack.length;
    backStack.length = 0;
    backStack.push(...saved);
    return { afterSwap, afterReopen };
  });
  assert(
    overlaySwap.afterSwap.depth === 1
      && overlaySwap.afterSwap.names[0] === 'x-to'
      && overlaySwap.afterReopen === 1,
    `replaceOverlay() renames the top back-stack entry at constant depth (got ${JSON.stringify(overlaySwap)})`,
  );

  // --- Per-format geometry (#47) -------------------------------------------
  // The failure that matters for a 3D viewer is a canvas that comes up blank:
  // the module loaded, the overlay opened, and nothing is on screen. WebGL is
  // unreliable headless, so instead of reading pixels we assert on what the
  // viewer itself reports having parsed — parseModel() is exactly the seam
  // mount() renders from, and it needs no GPU. Each fixture is the same unit
  // cube, so every format must report a 1x1x1 bounding box and a real vertex
  // count (36 where the loader hands back non-indexed triangles, 8 where it
  // keeps the index).
  const modelParse = await page.evaluate(async (files) => {
    const mod = await import('/vendor/modelviewer.js');
    const toBuffer = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer;
    const out = {};
    for (const [name, b64] of Object.entries(files)) {
      try {
        out[name] = { ok: true, info: (await mod.parseModel(toBuffer(b64), name)).info };
      } catch (err) {
        out[name] = { ok: false, message: (err && err.message) || String(err) };
      }
    }
    // An adjacent-but-unsupported extension must be named, not silently retried
    // as some other format. STEP is the realistic one: MCAD's lingua franca, and
    // no three.js loader can touch it (it needs a geometry kernel).
    try {
      await mod.parseModel(toBuffer(files['cube.stl']), 'part.step');
      out['part.step'] = { ok: true };
    } catch (err) {
      out['part.step'] = { ok: false, message: err.message };
    }
    return out;
  }, Object.fromEntries(Object.entries(MODEL_FIXTURES).map(([k, v]) => [k, v.toString('base64')])));

  const cubeBox = (info) => info && [info.size.x, info.size.y, info.size.z].every((n) => Math.abs(n - 1) < 1e-4);
  for (const [name, expectVertices] of [
    ['cube.stl', 36],        // STLLoader: non-indexed, one vertex per triangle corner
    ['cube.obj', 36],        // OBJLoader: same
    ['cube.ply', 8],         // PLYLoader keeps the face index, so vertices stay shared
    ['cube-binary.ply', 8],  // …and the binary branch must agree with the ASCII one
    ['cube.3mf', 8],
    ['cube.glb', 8],
    ['embedded.gltf', 8],
  ]) {
    const got = modelParse[name] || {};
    assert(
      got.ok && got.info.meshCount >= 1 && got.info.vertexCount === expectVertices && cubeBox(got.info),
      `  ${name} parses to a 1x1x1 mesh with ${expectVertices} vertices (got ${JSON.stringify(got.ok ? got.info : got.message)})`,
    );
  }
  assert(modelParse['cube.obj'] && /Materials \(\.mtl\)/.test((modelParse['cube.obj'].info || {}).note || ''),
    '  cube.obj reports the unloaded-.mtl caveat (its geometry still renders)');

  // The three refusals, each of which must say what is wrong rather than leave a
  // black canvas — the whole point of routing these to the viewer at all.
  const refusals = [
    ['external.gltf', /references separate files \(cube\.bin\)/, 'names the external .bin and points at .glb'],
    ['draco.glb', /Draco-compressed/, 'names Draco as the reason it cannot decode'],
    ['part.step', /\.step isn't a 3D format/, 'names the unsupported extension'],
  ];
  for (const [name, pattern, what] of refusals) {
    const got = modelParse[name] || {};
    assert(got.ok === false && pattern.test(got.message || ''),
      `  ${name} refused with a message that ${what} (got ${JSON.stringify(got.message)})`);
  }

  // Full mount(): the renderer, the canvas, and the dispose() that releases the
  // WebGL context — the leak that silently wedges every later viewer once the
  // browser's ~16-context cap is hit. Skipped rather than failed where headless
  // has no GL at all, which is why the geometry assertions above avoid it.
  const mountResult = await page.evaluate(async (b64) => {
    const mod = await import('/vendor/modelviewer.js');
    const host = document.createElement('div');
    host.style.cssText = 'width:320px;height:400px';
    document.body.appendChild(host);
    try {
      const handle = await mod.mount(host, Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer, 'cube.glb');
      const mounted = !!host.querySelector('canvas');
      handle.dispose();
      return { ok: true, mounted, cleared: !host.querySelector('canvas'), vertexCount: handle.info.vertexCount };
    } catch (err) {
      return { ok: false, message: (err && err.message) || String(err) };
    } finally {
      host.remove();
    }
  }, MODEL_FIXTURES['cube.glb'].toString('base64'));
  if (!mountResult.ok && /WebGL|context/i.test(mountResult.message || '')) {
    console.log(`  • skipped: mount() render path (no WebGL in this browser: ${mountResult.message})`);
  } else {
    assert(mountResult.ok && mountResult.mounted && mountResult.cleared && mountResult.vertexCount === 8,
      `  mount() renders a .glb into a canvas and dispose() removes it (got ${JSON.stringify(mountResult)})`);
  }

  // ECAD viewer module loads and the vendored KiCanvas bundle evaluates far
  // enough to register its custom elements. Importing the wrapper alone would
  // only prove the wrapper parses (it defers the bundle until mount()), so we
  // drive loadKicanvas()'s import path directly. Still GPU-free: defining a
  // custom element creates no WebGL context — only mounting one would.
  const ecadViewerExport = await page.evaluate(async () => {
    try {
      const mod = await import('/vendor/ecadviewer.js');
      return typeof mod.mount;
    } catch (err) {
      return 'error: ' + ((err && err.message) || String(err));
    }
  });
  assert(ecadViewerExport === 'function', `ECAD viewer module imports and exports mount() (got "${ecadViewerExport}")`);
  const kicanvasDefined = await page.evaluate(async () => {
    try {
      await import('/vendor/kicanvas/kicanvas.js');
      await customElements.whenDefined('kicanvas-embed');
      return !!customElements.get('kicanvas-embed') && !!customElements.get('kicanvas-source');
    } catch (err) {
      return 'error: ' + ((err && err.message) || String(err));
    }
  });
  assert(kicanvasDefined === true, `vendored KiCanvas registers <kicanvas-embed> + <kicanvas-source> (got ${JSON.stringify(kicanvasDefined)})`);

  // --- git review overlays (#45), in the real browser engine ---
  // The endpoints are covered by runGitReviewTests() below; what has to be
  // proven *here* is the rendering, because the two invariants that matter are
  // client-side: diff content and filenames are agent-authored, so they must
  // reach the DOM as text nodes and never as markup, and add/del must be
  // distinguishable by more than colour.
  const gitOverlays = await page.evaluate(() => ({
    list: !!document.getElementById('fb-gitview') && !!document.getElementById('fb-gitview-body'),
    diff: !!document.getElementById('fb-diffview') && !!document.getElementById('fb-diffview-body'),
    button: !!document.getElementById('files-git'),
    // Both must start hidden — a new overlay that leaked in visible would also
    // shift the visual baselines.
    hidden: document.getElementById('fb-gitview').hidden && document.getElementById('fb-diffview').hidden,
    // The diff overlay comes after the list in document order, which is what
    // stacks it above (both are z-index 30).
    order: !!(document.getElementById('fb-gitview').compareDocumentPosition(
      document.getElementById('fb-diffview')) & Node.DOCUMENT_POSITION_FOLLOWING),
  }));
  assert(gitOverlays.list && gitOverlays.diff, '#fb-gitview + #fb-diffview overlays present in the DOM');
  assert(gitOverlays.button, 'files header has the git review button');
  assert(gitOverlays.hidden, 'both git overlays start hidden');
  assert(gitOverlays.order, '#fb-diffview follows #fb-gitview in the DOM (so it stacks above it)');

  // renderDiff with hostile content: an added line that is a complete <img
  // onerror> payload, and a filename carrying a tag. Nothing may be parsed as
  // markup, and the line classes must still be right.
  const diffRender = await page.evaluate(() => {
    renderDiff({
      insertions: 1, deletions: 1, truncated: false, binary: false,
      hunks: [{
        header: '@@ -1,2 +1,2 @@', section: 'function f() {', file: 'a.js',
        lines: [
          { t: 'ctx', oldNo: 1, newNo: 1, text: 'const ok = 1;' },
          { t: 'del', oldNo: 2, newNo: null, text: '  -not a marker' },
          { t: 'add', oldNo: null, newNo: 2, text: '<img src=x onerror="window.__pwned=1">' },
          { t: 'nonl', oldNo: null, newNo: null, text: 'No newline at end of file' },
        ],
      }],
    }, { path: '<b>tricky</b>.js', status: 'modified', oldPath: null });
    const body = document.getElementById('fb-diffview-body');
    const lines = [...body.querySelectorAll('.fb-diff-line')];
    const out = {
      injected: body.querySelectorAll('img, b, script').length,
      pwned: !!window.__pwned,
      classes: lines.map((l) => l.className),
      addText: body.querySelector('.fb-diff-add .fb-diff-text').textContent,
      delText: body.querySelector('.fb-diff-del .fb-diff-text').textContent,
      // The marker is a separate node, so a line of code that itself starts
      // with "-" is not mistaken for a deletion.
      marks: lines.map((l) => l.querySelector('.fb-diff-mark').textContent),
      gutter: lines.map((l) => l.querySelector('.fb-diff-no').textContent),
      hunkHead: body.querySelector('.fb-diff-hunk-range').textContent,
      summary: body.querySelector('.fb-diff-summary').textContent,
    };
    body.replaceChildren();
    return out;
  });
  assert(diffRender.injected === 0 && diffRender.pwned === false,
    `diff content cannot inject markup (found ${diffRender.injected} element(s), pwned=${diffRender.pwned})`);
  assert(diffRender.addText === '<img src=x onerror="window.__pwned=1">',
    `added line renders verbatim as text (got ${JSON.stringify(diffRender.addText)})`);
  assert(diffRender.delText === '  -not a marker',
    `the marker is stripped from the text, not left in it (got ${JSON.stringify(diffRender.delText)})`);
  assert(
    diffRender.classes.join('|') === 'fb-diff-line fb-diff-ctx|fb-diff-line fb-diff-del|fb-diff-line fb-diff-add|fb-diff-line fb-diff-nonl',
    `each line gets its type class (got ${JSON.stringify(diffRender.classes)})`,
  );
  assert(diffRender.marks.join('') === ' -+\\', `markers are space/-/+/\\ (got ${JSON.stringify(diffRender.marks)})`);
  assert(diffRender.gutter.join(',') === '1,2,2,', `gutter shows old-for-del, new-for-add (got ${diffRender.gutter})`);
  assert(diffRender.hunkHead === '@@ -1,2 +1,2 @@', `hunk header rendered (got ${diffRender.hunkHead})`);
  assert(diffRender.summary.includes('<b>tricky</b>.js'),
    `filename shown as text, tags and all (got ${JSON.stringify(diffRender.summary)})`);

  // renderGitList: same treatment for the changed-files list, plus the 44px
  // touch-target floor (#55) on its rows, which is the one thing a synthetic
  // payload can measure that the endpoint tests cannot.
  const listRender = await page.evaluate(() => {
    fbGitStatus = { repo: true, branch: 'feat/x', head: 'abc1234', truncated: false, files: [] };
    fbGitFiles = [
      { path: 'lib/a.js', oldPath: null, status: 'modified', insertions: 3, deletions: 1, binary: false, isDir: false, untracked: false },
      { path: 'we"ird<img>.txt', oldPath: null, status: 'untracked', insertions: null, deletions: null, binary: false, isDir: false, untracked: true },
      { path: 'new/name.js', oldPath: 'old/name.js', status: 'renamed', insertions: 0, deletions: 0, binary: false, isDir: false, untracked: false },
      { path: 'img.png', oldPath: null, status: 'modified', insertions: null, deletions: null, binary: true, isDir: false, untracked: false },
    ];
    renderGitList();
    document.getElementById('fb-gitview').hidden = false; // so a row can be measured
    const body = document.getElementById('fb-gitview-body');
    return {
      rows: body.querySelectorAll('.git-row').length,
      injected: body.querySelectorAll('img, script').length,
      badges: [...body.querySelectorAll('.git-row .git-badge')].map((b) => b.textContent),
      name: body.querySelectorAll('.git-file')[1].textContent,
      // Per span, not the concatenated textContent: the gaps between them come
      // from flex `gap`, so the text nodes sit flush against each other.
      summary: [...body.querySelectorAll('.git-summary span')].map((s) => s.textContent).join(' '),
      barName: document.getElementById('fb-gitview-name').textContent,
      badge: document.getElementById('files-git-count').textContent,
    };
  });
  assert(listRender.rows === 4, `changed-files list renders one row per file (got ${listRender.rows})`);
  assert(listRender.injected === 0, 'a filename cannot inject markup into the list');
  assert(listRender.name === 'we"ird<img>.txt', `filename with a quote and a tag renders as text (got ${JSON.stringify(listRender.name)})`);
  assert(listRender.badges.join('') === 'M?RM', `status letter per row (got ${listRender.badges.join('')})`);
  assert(listRender.summary === '4 files +3 -1', `summary totals insertions/deletions (got ${JSON.stringify(listRender.summary)})`);
  assert(listRender.barName === 'Changes · feat/x', `overlay bar names the branch (got ${JSON.stringify(listRender.barName)})`);
  const gitRowBox = await page.locator('#fb-gitview-body .git-row').first().boundingBox();
  assert(!!gitRowBox && gitRowBox.height >= 44,
    `changed-file row meets the 44px touch target (got ${gitRowBox && Math.round(gitRowBox.height)}px)`);
  // The Wrap button is a class flip, so pin that the class lands on the
  // scrolling container. Cleans the page back up afterwards.
  const wrapToggle = await page.evaluate(() => {
    fbSetWrap(false);
    const off = document.getElementById('fb-diffview-body').classList.contains('fb-diff-nowrap');
    fbSetWrap(true);
    const on = !document.getElementById('fb-diffview-body').classList.contains('fb-diff-nowrap');
    document.getElementById('fb-gitview').hidden = true;
    document.getElementById('fb-gitview-body').replaceChildren();
    fbGitStatus = null;
    fbGitFiles = [];
    renderGitBadge();
    return off && on;
  });
  assert(wrapToggle === true, 'Wrap drives .fb-diff-nowrap on the diff body');

  // --- text/hex viewer (sniff + hex render, in the real browser engine) ---
  // openCodeView() decides Text-vs-Hex from the bytes and renders both modes
  // itself, so the sniff + hex-dump helpers are the logic worth pinning. They're
  // global (inline onclick handlers prove it), so we exercise them directly with
  // crafted byte arrays — deterministic, no fixture file in the session cwd needed.
  const viewerToggle = await page.evaluate(() =>
    !!document.getElementById('fb-codeview-text') && !!document.getElementById('fb-codeview-hex'));
  assert(viewerToggle, 'text/hex viewer has Text + Hex toggle buttons in the DOM');

  const sniff = await page.evaluate(() => ({
    verilog: window.fbSniffIsText(new TextEncoder().encode('module foo;\n  wire a;\nendmodule\n')),
    nul: window.fbSniffIsText(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x1a])),
    utf8: window.fbSniffIsText(new TextEncoder().encode('héllo 中文')),
    empty: window.fbSniffIsText(new Uint8Array(0)),
  }));
  assert(sniff.verilog === true, 'fbSniffIsText: Verilog source sniffs as text');
  assert(sniff.nul === false, 'fbSniffIsText: bytes with a NUL sniff as binary');
  assert(sniff.utf8 === true, 'fbSniffIsText: UTF-8 high bytes (no NUL) sniff as text');
  assert(sniff.empty === true, 'fbSniffIsText: empty file sniffs as text');

  const hexDump = await page.evaluate(() =>
    window.fbRenderHex(new TextEncoder().encode('tt_um_i2c')));
  // 9 bytes → one row: offset 00000000, hex of "tt_um_i2c" (5f = '_' twice, a
  // double space after the 8th byte from the group gap), ascii column echoes it.
  assert(
    /^00000000 {2}74 74 5f 75 6d 5f 69 32 {2}63 /.test(hexDump) && /\|tt_um_i2c {7}\|$/.test(hexDump),
    `fbRenderHex: formats offset/hex/ascii row (got "${JSON.stringify(hexDump)}")`,
  );

  // --- Android hardware Back / history back-stack (#53) ---
  // Runs here because the session view + file browser are both open: that is
  // the nested state the back-stack has to unwind one level at a time. Leaves
  // the browser open again so the ← assertions below are unaffected.
  await runBackNavigationTests(page);

  await page.locator('#files-view .btn-back').click();
  await page.waitForFunction(
    () => !document.querySelector('#files-view').classList.contains('active'),
    { timeout: 5000 },
  );
  assert(true, 'files-view closed back to the session');

  // Phase 4 fence: with the session still open, verify the soft-keyboard pin.
  await runKeyboardFenceTests(page, backend);

  // Back from the session view itself must land on the list, not exit the app.
  await runSessionBackTest(page);

  // --- the list, the layers over the terminal, and Back ---
  await runShellChecks({ browser, url: URL, assert });

  await browser.close();

  // --- key endpoints (throwaway tmux window) ---
  await runKeyEndpointTests();

  // --- image upload (throwaway tmux window) ---
  await runUploadTests();

  // --- file browser (throwaway tmux window rooted at a fixture dir) ---
  await runFileBrowserTests();

  // --- git review (throwaway tmux window rooted at a fixture git repo) ---
  await runGitReviewTests();

  if (failures) {
    console.error(`\n${failures} assertion(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll assertions passed.');
}

// Accessibility fence (#55). Everything here regressed silently before, and
// each item is a one-line CSS/JS change away from regressing again:
//   * an open dialog exposes aria-modal, pulls focus in, hands it back on close,
//     and leaves NOTHING focusable behind the scrim (you could tab through an
//     open Kill confirmation into the list underneath);
//   * keyboard focus paints a ring — including on the new-session input, whose
//     :focus rule used to hard-disable the outline;
//   * the touch-target floor is 44px and stays 44px in PWA-standalone, which is
//     the primary usage mode and used to shrink it to 40;
//   * prefers-reduced-motion actually stops the infinite loops;
//   * <meta theme-color> tracks the active theme's --bg for every theme.
async function runA11yTests(page) {
  console.log('\na11y (#55)');

  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),' +
    'select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

  // Focusables that are visible, outside the given panel, and not covered by an
  // inert ancestor (or the aria-hidden fallback) — i.e. what a Tab key could
  // still reach while a modal is up. Must be empty.
  const leakedBehind = (panelSel) => page.evaluate(([sel, focusable]) => {
    const panel = document.querySelector(sel);
    return Array.from(document.querySelectorAll(focusable))
      .filter((el) => !panel.contains(el))
      .filter((el) => el.getClientRects().length > 0)
      .filter((el) => !el.closest('[inert]') && el.getAttribute('aria-hidden') !== 'true')
      .map((el) => el.id || el.className || el.tagName)
      .slice(0, 8);
  }, [panelSel, FOCUSABLE]);

  // --- 1. drawer: aria-modal + focus move + inert background + focus restore
  try {
    const opener = page.locator('button.btn-header[title="Settings"]');
    await opener.click();
    await page.waitForTimeout(80);
    const drawer = await page.evaluate(() => {
      const d = document.getElementById('appearance-drawer');
      const panel = d.querySelector('[role="dialog"], [role="alertdialog"]');
      return {
        ariaModal: panel.getAttribute('aria-modal'),
        ariaHidden: d.getAttribute('aria-hidden'),
        focusInside: panel.contains(document.activeElement),
        backgroundInert: !!document.getElementById('window-list').closest('[inert]'),
      };
    });
    assert(drawer.ariaModal === 'true', `appearance drawer exposes aria-modal="true" (got ${drawer.ariaModal})`);
    assert(drawer.ariaHidden === 'false', 'appearance drawer clears aria-hidden while open');
    assert(drawer.focusInside, 'focus moves into the drawer on open');
    assert(drawer.backgroundInert, 'list behind the drawer is inert');
    const leaked = await leakedBehind('#appearance-drawer [role="dialog"]');
    assert(leaked.length === 0, `nothing focusable behind the open drawer (leaked: ${JSON.stringify(leaked)})`);

    await page.locator('#appearance-drawer .appearance-close').click();
    await page.waitForTimeout(80);
    const afterClose = await page.evaluate(() => ({
      restored: document.activeElement === document.querySelector('button.btn-header[title="Settings"]'),
      released: !document.getElementById('window-list').closest('[inert]'),
      ariaHidden: document.getElementById('appearance-drawer').getAttribute('aria-hidden'),
    }));
    assert(afterClose.restored, 'focus returns to the opening button on close');
    assert(afterClose.released, 'background inert is released on close');
    assert(afterClose.ariaHidden === 'true', 'drawer is aria-hidden again after close');
  } catch (err) {
    console.error(`  ✗ dialog semantics errored: ${err.message}`);
    failures += 1;
  }

  // --- 2. destructive confirm: same guarantees, plus a safe initial focus
  try {
    await page.evaluate(() => { window.__e2eConfirm = confirmDialog('e2e a11y probe?', 'Kill'); });
    await page.waitForTimeout(80);
    const confirmState = await page.evaluate(() => {
      const m = document.getElementById('confirm-modal');
      const panel = m.querySelector('[role="alertdialog"]');
      return {
        ariaModal: panel.getAttribute('aria-modal'),
        onCancel: document.activeElement === m.querySelector('[data-confirm="no"]'),
        listInert: !!document.getElementById('window-list').closest('[inert]'),
      };
    });
    assert(confirmState.ariaModal === 'true', 'Kill confirm exposes aria-modal="true"');
    assert(confirmState.onCancel, 'Kill confirm focuses Cancel, not the danger button');
    assert(confirmState.listInert, 'session list is inert behind the Kill confirm');
    const leaked = await leakedBehind('#confirm-modal [role="alertdialog"]');
    assert(leaked.length === 0, `nothing focusable behind the Kill confirm (leaked: ${JSON.stringify(leaked)})`);

    await page.locator('#confirm-modal [data-confirm="no"]').click();
    const resolved = await page.evaluate(() => window.__e2eConfirm);
    assert(resolved === false, 'Cancel resolves confirmDialog() to false');
    const released = await page.evaluate(() =>
      !document.getElementById('window-list').closest('[inert]'));
    assert(released, 'inert released after the confirm closes');
  } catch (err) {
    console.error(`  ✗ confirm-dialog a11y errored: ${err.message}`);
    failures += 1;
  }

  // --- 3. :focus-visible paints a ring (keyboard focus, not pointer)
  try {
    await page.evaluate(() => document.body.focus());
    await page.keyboard.press('Tab');
    const ring = await page.evaluate(() => {
      const el = document.activeElement;
      const cs = getComputedStyle(el);
      return {
        tag: el.tagName,
        matches: el.matches(':focus-visible'),
        width: cs.outlineWidth,
        style: cs.outlineStyle,
      };
    });
    assert(ring.matches, `first Tab lands on a :focus-visible element (${ring.tag})`);
    assert(
      ring.style !== 'none' && parseFloat(ring.width) >= 2,
      `keyboard focus paints an outline (got ${ring.style} ${ring.width})`,
    );
    // The new-session input's own :focus rule used to set outline:none outright,
    // and at id specificity it beat any global ring. Drive the focus from the
    // keyboard (Tab out and back) so :focus-visible really engages.
    await page.locator('button.btn-header[title="New terminal"]').click();
    await page.locator('#new-session-modal').waitFor({ state: 'visible', timeout: 2000 });
    await page.waitForTimeout(80);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    const inputRing = await page.evaluate(() => {
      const i = document.getElementById('new-session-name-input');
      const cs = getComputedStyle(i);
      return {
        focused: document.activeElement === i,
        visible: i.matches(':focus-visible'),
        style: cs.outlineStyle,
        width: cs.outlineWidth,
      };
    });
    assert(inputRing.focused && inputRing.visible,
      `#new-session-name-input takes keyboard focus-visible (focused=${inputRing.focused}, visible=${inputRing.visible})`);
    assert(
      inputRing.style !== 'none' && parseFloat(inputRing.width) >= 2,
      `#new-session-name-input keeps a focus ring when focus-visible (got ${inputRing.style} ${inputRing.width})`,
    );
    await page.locator('#new-session-modal .new-session-close-btn').click();
    await page.locator('#new-session-modal').waitFor({ state: 'hidden', timeout: 2000 });
  } catch (err) {
    console.error(`  ✗ focus-visible errored: ${err.message}`);
    failures += 1;
  }

  // --- 4. touch-target floor, including PWA-standalone
  try {
    const tap = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--btn-tap').trim());
    assert(parseFloat(tap) >= 44, `--btn-tap floor is >= 44px (got ${tap})`);

    // The keybar lives in the (hidden) session view, so probe the rule itself:
    // .key sets an explicit height, which computes without a flex parent.
    const keyHeight = await page.evaluate(() => {
      const el = document.createElement('div');
      el.className = 'key';
      document.body.appendChild(el);
      const h = getComputedStyle(el).height;
      el.remove();
      return h;
    });
    assert(parseFloat(keyHeight) >= 44, `.key height is >= 44px (got ${keyHeight})`);

    // `(display-mode: standalone)` is the primary usage mode and it used to
    // shrink the floor to 40px. Neither Playwright nor CDP can emulate that
    // media feature (Emulation.setEmulatedMedia ignores it), so pin it at the
    // source: the standalone block must not redefine --btn-tap at all.
    const standaloneBlock = await page.evaluate(async () => {
      const css = await (await fetch('/style.css')).text();
      const i = css.indexOf('@media (display-mode: standalone)');
      if (i < 0) return null;
      // Walk braces from the block's opening { to its matching }.
      let depth = 0;
      let end = i;
      for (let j = css.indexOf('{', i); j < css.length; j++) {
        if (css[j] === '{') depth += 1;
        else if (css[j] === '}') { depth -= 1; if (depth === 0) { end = j; break; } }
      }
      return css.slice(i, end + 1);
    });
    assert(standaloneBlock !== null, 'style.css has a (display-mode: standalone) block');
    assert(
      standaloneBlock !== null && !/--btn-tap\s*:/.test(standaloneBlock),
      'PWA-standalone does not shrink --btn-tap below the 44px floor',
    );
  } catch (err) {
    console.error(`  ✗ touch-target floor errored: ${err.message}`);
    failures += 1;
  }

  // --- 5. prefers-reduced-motion stops the infinite loops
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const motion = await page.evaluate(() => {
      // The bell/running indicators only exist on a card in that state, so probe
      // the rules with throwaway nodes rather than waiting for a real bell.
      const probes = {
        bellCard: 'window-card has-bell',
        runCard: 'window-card is-running',
        dot: 'bell-dot',
        toast: 'toast',
      };
      const out = {};
      for (const [k, cls] of Object.entries(probes)) {
        const el = document.createElement('div');
        el.className = cls;
        document.body.appendChild(el);
        out[k] = getComputedStyle(el).animationName;
        el.remove();
      }
      return out;
    });
    for (const [k, name] of Object.entries(motion)) {
      assert(name === 'none', `reduced-motion: ${k} animation disabled (got "${name}")`);
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const restored = await page.evaluate(() => {
      const el = document.createElement('div');
      el.className = 'bell-dot';
      document.body.appendChild(el);
      const n = getComputedStyle(el).animationName;
      el.remove();
      return n;
    });
    assert(restored === 'dot-pulse', `the pulse comes back without the preference (got "${restored}")`);
  } catch (err) {
    console.error(`  ✗ reduced-motion errored: ${err.message}`);
    failures += 1;
    await page.emulateMedia({ reducedMotion: 'no-preference' }).catch(() => {});
  }

  // --- 6. <meta theme-color> follows the theme (it was pinned to Midnight)
  try {
    const themes = await page.evaluate(() =>
      (typeof THEMES !== 'undefined' ? THEMES : []).map((t) => t.id));
    const original = await page.evaluate(() =>
      (typeof getThemePref === 'function' ? getThemePref() : 'midnight'));
    for (const id of themes) {
      const res = await page.evaluate((theme) => {
        setTheme(theme);
        const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
        const meta = document.querySelector('meta[name="theme-color"]');
        return { bg, meta: meta && meta.getAttribute('content') };
      }, id);
      assert(
        !!res.meta && res.meta.toLowerCase() === res.bg.toLowerCase(),
        `theme-color matches --bg for "${id}" (meta ${res.meta} vs --bg ${res.bg})`,
      );
    }
    await page.evaluate((t) => setTheme(t), original);
  } catch (err) {
    console.error(`  ✗ theme-color errored: ${err.message}`);
    failures += 1;
  }

  // --- 7. the terminal iframe is labelled
  const frameTitle = await page.locator('#terminal-frame').getAttribute('title');
  assert(!!frameTitle, `#terminal-frame has a title (got "${frameTitle}")`);
}

// Android hardware/gesture Back (#53).
//
// Before the back-stack registry no overlay pushed a history entry, so Back from
// any of them exited the whole PWA. These assertions pin the three properties
// that fix depends on:
//
//   1. Back closes the top overlay and *stays in the app* — proven by a marker
//      set on window: a real document navigation would wipe it, so its survival
//      (plus an unchanged URL) is the difference between "closed the overlay"
//      and "left the page".
//   2. Nested overlays unwind exactly one level per press (files → path-actions
//      here: the first Back must leave the file browser standing).
//   3. A programmatic close (the sheet's × button) consumes its own history
//      entry, so history.length doesn't creep and the *next* Back closes the
//      surface below rather than firing at a stale entry or exiting the app.
//
// Entry state: session view open with the file browser on top of it. Exit state:
// the same, so the caller's remaining files-view assertions are unaffected.
async function runBackNavigationTests(page) {
  console.log('\nback-navigation (#53)');
  // backStack is a top-level `const` in index.html's classic script — a lexical
  // global reachable by bare name in page context (same trick as nativeTerm),
  // not a property of window.
  const stackNames = () => page.evaluate(() => backStack.map((e) => e.name));
  const depth = () => page.evaluate(() => (history.state && history.state.hbDepth) || 0);
  const alive = () => page.evaluate(() => window.__hbBackMarker === 'alive');
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  try {
    await page.evaluate(() => { window.__hbBackMarker = 'alive'; });
    const urlBefore = page.url();

    const base = await stackNames();
    assert(eq(base, ['session', 'files']),
      `session + file browser each register one back-stack entry (got ${JSON.stringify(base)})`);
    assert((await depth()) === 2, `history state records the stack depth (got ${await depth()})`);

    // --- nested: files → path-actions sheet, one level per Back ---
    await page.evaluate(() => openPathActions('', 'e2e-back'));
    await page.waitForSelector('#path-actions-modal.open', { timeout: 3000 });
    const nested = await stackNames();
    assert(eq(nested, ['session', 'files', 'pathactions']),
      `a sheet opened over the file browser stacks a third entry (got ${JSON.stringify(nested)})`);

    await page.goBack();
    await page.waitForFunction(
      () => !document.getElementById('path-actions-modal').classList.contains('open'),
      { timeout: 3000 },
    );
    assert(true, 'Back closes the path-actions sheet');
    const filesStillOpen = await page.evaluate(() =>
      document.getElementById('files-view').classList.contains('active'));
    assert(filesStillOpen, 'the same Back leaves the file browser underneath open (one level per press)');
    assert(eq(await stackNames(), ['session', 'files']),
      'the back-stack shed exactly one entry');
    assert(page.url() === urlBefore, `Back did not navigate the document (url still ${page.url()})`);
    assert(await alive(), 'Back closed the overlay in-page — the app was not exited');

    // --- directory depth: Back walks up a level, it doesn't leave the browser ---
    // Directory depth deliberately gets no history entry of its own; instead the
    // files entry's close fn is the same step function the ← button runs, and it
    // re-arms itself while a parent directory remains. The browser is sitting at
    // its jail root here, so fake the parent a row tap would have set.
    await page.evaluate(() => { fbParent = ''; });
    await page.goBack();
    await page.waitForFunction(
      () => {
        const el = document.querySelector('#files-list');
        return el && !el.textContent.includes('Loading');
      },
      { timeout: 8000 },
    );
    assert(
      await page.evaluate(() => document.getElementById('files-view').classList.contains('active')),
      'Back from a subdirectory walks up a level instead of closing the file browser',
    );
    assert(eq(await stackNames(), ['session', 'files']),
      'the file browser stays registered after walking up (its entry is re-armed)');
    assert((await depth()) === 2, `the re-armed entry restores the stack depth (got ${await depth()})`);

    // --- programmatic close (×) keeps history in sync ---
    const lenBefore = await page.evaluate(() => history.length);
    await page.evaluate(() => openPathActions('', 'e2e-back-x'));
    await page.waitForSelector('#path-actions-modal.open', { timeout: 3000 });
    await page.locator('#path-actions-modal [data-path-act="cancel"]').click();
    await page.waitForFunction(
      () => !document.getElementById('path-actions-modal').classList.contains('open'),
      { timeout: 3000 },
    );
    // The × consumes the entry it pushed, so we settle back at depth 2.
    await page.waitForFunction(
      () => (history.state && history.state.hbDepth) === 2,
      { timeout: 3000 },
    );
    const lenAfter = await page.evaluate(() => history.length);
    assert(lenAfter <= lenBefore + 1,
      `closing via × doesn't grow history (${lenBefore} → ${lenAfter})`);
    assert(eq(await stackNames(), ['session', 'files']),
      'closing via × unregisters the sheet from the back-stack');

    // The next Back must act on the surface below (the file browser) — not be
    // swallowed by a stale entry, and not exit the app.
    await page.goBack();
    await page.waitForFunction(
      () => !document.getElementById('files-view').classList.contains('active'),
      { timeout: 3000 },
    );
    assert(true, 'after an × close, the next Back closes the file browser');
    const sessionStillOpen = await page.evaluate(() =>
      document.getElementById('session-view').classList.contains('active'));
    assert(sessionStillOpen, 'that Back stopped at the session view rather than unwinding further');
    assert(await alive(), 'no Back press in this sequence navigated away from the app');
    assert(eq(await stackNames(), ['session']),
      `only the session entry is left registered (got ${JSON.stringify(await stackNames())})`);
  } catch (err) {
    console.error(`  ✗ back-navigation errored: ${err.message}`);
    failures += 1;
  }

  // Restore the entry state (session + file browser open) for the caller.
  const filesOpen = await page.evaluate(() =>
    document.getElementById('files-view').classList.contains('active'));
  if (!filesOpen) {
    await page.locator('.btn-files').click();
    await page.waitForSelector('#files-view.active', { timeout: 5000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('#files-list');
        return el && !el.textContent.includes('Loading');
      },
      { timeout: 8000 },
    );
  }
}

// Back from the session view returns to the list instead of exiting the PWA
// (#53). Run last in the browser phase: it tears the terminal down.
async function runSessionBackTest(page) {
  console.log('\nback-navigation (session view)');
  try {
    await page.evaluate(() => { window.__hbBackMarker = 'alive'; });
    const names = await page.evaluate(() => backStack.map((e) => e.name));
    assert(JSON.stringify(names) === JSON.stringify(['session']),
      `only the session view is registered before the final Back (got ${JSON.stringify(names)})`);
    await page.goBack();
    await page.waitForSelector('#list-view.active', { timeout: 8000 });
    assert(true, 'Back from the session view returns to the window list');
    assert(await page.evaluate(() => window.__hbBackMarker === 'alive'),
      'Back from the session view did not exit the app');
    assert(await page.evaluate(() => backStack.length === 0),
      'the back-stack is empty on the list view — a further Back is the browser\'s to handle');
  } catch (err) {
    console.error(`  ✗ session back-navigation errored: ${err.message}`);
    failures += 1;
  }
}

// UI polish fences (#57): the four things that were indistinguishable, oversized,
// OS-drawn or un-dismissable.
//
//  1. a failed fetch renders .error-state, NOT the .empty-state it used to share
//     with "you have no sessions";
//  2. the keybar is one row either way up, and more keys float above it (#71),
//     without dropping .key below the 44px floor #55 established;
//  3. list placeholders carry a spinner and one spelling of the ellipsis;
//  4. icons are inline SVG (theme-following) rather than OS emoji;
//  5. the debug HUD's × clears the localStorage key and unmounts.
async function runPolishTests(page) {
  console.log('\npolish (#57)');

  // --- 1. error state is its own thing
  try {
    await page.route('**/api/windows', (route) => route.abort());
    await page.evaluate(() => refresh());
    const state = await page.evaluate(() => {
      const list = document.getElementById('window-list');
      const err = list.querySelector('.error-state');
      return {
        hasError: !!err,
        emptyCount: list.querySelectorAll('.empty-state').length,
        role: err && err.getAttribute('role'),
        svg: !!(err && err.querySelector('svg.icon')),
        text: (err && err.textContent.trim()) || '',
      };
    });
    assert(state.hasError, 'a failed /api/windows renders .error-state');
    assert(state.emptyCount === 0, `the error does NOT reuse .empty-state (found ${state.emptyCount})`);
    assert(state.role === 'alert', `error state is role="alert" (got ${state.role})`);
    assert(state.svg, 'error state carries an icon');
    assert(/Could not connect/.test(state.text), `error text preserved (got "${state.text}")`);

    await page.unroute('**/api/windows');
    await page.evaluate(() => refresh());
    await page.waitForFunction(
      () => !document.querySelector('#window-list .error-state'),
      { timeout: 5000 },
    );
    assert(true, 'the list recovers once the endpoint comes back');
  } catch (err) {
    console.error(`  ✗ error-state errored: ${err.message}`);
    failures += 1;
    await page.unroute('**/api/windows').catch(() => {});
    await page.evaluate(() => refresh()).catch(() => {});
  }

  // Probe the keybar rules with throwaway nodes: the real keybar lives in the
  // (hidden) session view, and these are the ancestor-dependent selectors.
  const probeKeybar = () => page.evaluate(() => {
    const bar = document.createElement('div');
    bar.className = 'keybar expanded';
    bar.innerHTML = '<div class="keybar-rows"><div class="keybar-panel" hidden><div class="key-strip"><button class="key">a</button></div></div>'
      + '<div class="keybar-row"><div class="key-strip">' + '<button class="key">k</button>'.repeat(40) + '</div><button class="key">x</button></div></div>';
    document.body.appendChild(bar);
    const rows = bar.querySelector('.keybar-rows'), panel = bar.querySelector('.keybar-panel');
    const closed = rows.offsetHeight;
    panel.hidden = false;
    const p = panel.getBoundingClientRect(), r = rows.getBoundingClientRect();
    const out = {
      closed, open: rows.offsetHeight, above: p.height > 44 && Math.abs(p.bottom - r.top) <= 2,
      smallest: Math.min(...[...bar.querySelectorAll('.key')].map((k) => Math.min(k.offsetWidth, k.offsetHeight))),
      last: bar.querySelector('.keybar-row > .key').getBoundingClientRect().right <= innerWidth,
    };
    bar.remove();
    return out;
  });

  // --- 2. one row either way up: more keys never make the bar higher (#71)
  const portraitViewport = page.viewportSize();
  try {
    for (const [name, size] of [['portrait', portraitViewport], ['landscape', { width: 844, height: 390 }]]) {
      await page.setViewportSize(size);
      await page.waitForTimeout(60);
      const k = await probeKeybar();
      assert(k.closed < 100 && k.open === k.closed && k.above, `${name}: the keybar is one row, and more keys float above it (${JSON.stringify(k)})`);
      assert(k.smallest >= 44 && k.last, `${name}: keys keep the 44px floor, the fixed ones on the screen (${JSON.stringify(k)})`);
    }
  } catch (err) {
    console.error(`  ✗ landscape keybar errored: ${err.message}`);
    failures += 1;
  } finally {
    if (portraitViewport) await page.setViewportSize(portraitViewport).catch(() => {});
    await page.waitForTimeout(60);
  }

  // --- 3. loading affordance + a single ellipsis spelling
  try {
    const html = await page.evaluate(async () => (await fetch('/')).text());
    assert(/class="loading-state"/.test(html), 'the list ships a .loading-state placeholder');
    assert(/class="loading-spinner"/.test(html), 'the loading placeholder carries a spinner');
    assert(!/Loading\.\.\./.test(html.replace(/\/\/[^\n]*/g, '')), 'no ASCII "Loading..." left in the markup');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    const spin = await page.evaluate(() => {
      const el = document.createElement('div');
      el.className = 'loading-spinner';
      document.body.appendChild(el);
      const cs = getComputedStyle(el);
      const out = { name: cs.animationName, duration: cs.animationDuration };
      el.remove();
      return out;
    });
    assert(spin.name === 'run-spin', `the loading spinner reuses run-spin (got "${spin.name}")`);
    assert(
      parseFloat(spin.duration) >= 2,
      `reduced-motion slows the loading spinner rather than freezing it (got ${spin.duration})`,
    );
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  } catch (err) {
    console.error(`  ✗ loading affordance errored: ${err.message}`);
    failures += 1;
    await page.emulateMedia({ reducedMotion: 'no-preference' }).catch(() => {});
  }

  // --- 4. icons are inline SVG that follow currentColor
  try {
    const icons = await page.evaluate(() => ({
      dir: fbIcon('dir'),
      pdf: fbIcon('pdf'),
      bell: icon('bell-off-all'),
      fab: document.querySelector('.keybar-fab').innerHTML,
      upload: document.querySelector('.key-upload').innerHTML,
    }));
    for (const [k, markup] of Object.entries(icons)) {
      assert(/^<svg/.test(markup.trim()), `${k} renders an inline <svg> (got "${markup.slice(0, 24)}")`);
      assert(/stroke="currentColor"/.test(markup), `${k} inherits currentColor, so it themes`);
    }
    const emoji = await page.evaluate(() =>
      /[\u{1F300}-\u{1FAFF}]/u.test(document.getElementById('keybar').textContent));
    assert(!emoji, 'no emoji left in the keybar');
  } catch (err) {
    console.error(`  ✗ iconography errored: ${err.message}`);
    failures += 1;
  }

  // --- 5. the debug HUD has an off switch that actually turns it off
  // On its own page: arming debug mounts persistent overlays, and this asserts
  // they're gone afterwards — no reason to drag that through the main flow.
  try {
    const dbg = await page.context().newPage();
    await dbg.addInitScript(() => {
      try { localStorage.setItem('uptelier:debug', '1'); } catch (_) {}
    });
    await dbg.goto(URL, { waitUntil: 'load' });
    await dbg.waitForSelector('#kb-hud', { timeout: 5000 });
    assert(true, 'uptelier:debug=1 mounts #kb-hud');
    const offBtn = dbg.locator('#kb-hud .hud-off');
    assert(await offBtn.count() === 1, 'the HUD carries an off switch');

    await offBtn.click();
    // The HUD re-renders on a 250ms interval — outlast it so a re-mount would show.
    await dbg.waitForTimeout(500);
    const after = await dbg.evaluate(() => ({
      hud: !!document.getElementById('kb-hud'),
      grab: !!document.getElementById('grab-diag-hud'),
      ls: (() => { try { return localStorage.getItem('uptelier:debug'); } catch (_) { return 'err'; } })(),
      flag: typeof debugEnabled !== 'undefined' ? debugEnabled : null,
    }));
    assert(!after.hud, 'the × unmounts #kb-hud and it stays unmounted');
    assert(!after.grab, 'the × unmounts #grab-diag-hud too');
    assert(after.ls === null, `the × clears uptelier:debug (got ${JSON.stringify(after.ls)})`);
    assert(after.flag === false, 'debugEnabled is false after the off switch');
    await dbg.close();
  } catch (err) {
    console.error(`  ✗ debug HUD off-switch errored: ${err.message}`);
    failures += 1;
  }
}

// Landscape for file-browser viewer overlays (#124).
//
// The portrait lock is a terminal accommodation (soft keyboard + keybar), and
// none of it is on screen behind a viewer — so a board, schematic, model, image,
// PDF, diff or source file may be read sideways. Four things have to hold:
//
//   1. every viewer overlay opts in with data-landscape, and nothing else does
//      (the grab overlay shares the .fb-overlay shell but IS a terminal surface);
//   2. the body class tracks the overlays' `hidden` attribute in both directions,
//      including a viewer→viewer swap and a diff closing onto its still-open
//      changed-file list, neither of which may drop the class;
//   3. the rotate cover is actually suppressed while the class is set;
//   4. the runtime portrait lock (the Android half) is wired to lock/unlock.
async function runViewerLandscapeTests(page) {
  console.log('\nlandscape viewer overlays (#124)');

  const OPT_IN = [
    'fb-lightbox', 'fb-viewer', 'fb-codeview',
    'fb-htmlview', // page preview: its desktop-width mode wants the long side
    'fb-gitview', 'fb-diffview', // #45's review surface — same rationale
  ];
  const portraitViewport = page.viewportSize();

  // Flip an overlay's `hidden` and let the MutationObserver's microtask settle.
  const setHidden = (ids, hidden) => page.evaluate(async ({ ids, hidden }) => {
    for (const id of ids) document.getElementById(id).hidden = hidden;
    await new Promise((r) => requestAnimationFrame(() => r()));
    return document.body.classList.contains('viewer-landscape');
  }, { ids, hidden });

  try {
    const marks = await page.evaluate((optIn) => ({
      optIn: optIn.filter((id) => {
        const el = document.getElementById(id);
        return el && el.hasAttribute('data-landscape');
      }),
      all: Array.from(document.querySelectorAll('.fb-overlay[data-landscape]')).map((el) => el.id),
      grab: document.getElementById('grab-overlay').hasAttribute('data-landscape'),
      klass: document.body.classList.contains('viewer-landscape'),
    }), OPT_IN);
    assert(
      marks.optIn.length === OPT_IN.length,
      `all ${OPT_IN.length} viewer overlays carry data-landscape (got ${marks.optIn.length}: ${marks.optIn.join(', ')})`,
    );
    assert(marks.all.length === OPT_IN.length, `nothing else opts in (found ${marks.all.join(', ')})`);
    assert(!marks.grab, 'the grab overlay does NOT opt in — it is a terminal surface, not a viewer');
    assert(!marks.klass, 'no .viewer-landscape on the body with every overlay closed');

    assert(await setHidden(['fb-viewer'], false), 'opening a viewer sets body.viewer-landscape');
    // Source: viewer → code viewer. The class must survive the handover; a
    // per-viewer counter that decremented on close would drop it here.
    await setHidden(['fb-codeview'], false);
    const swapped = await setHidden(['fb-viewer'], true);
    assert(swapped, 'a viewer→viewer swap (Source) keeps the class while the second is open');
    assert(!(await setHidden(['fb-codeview'], true)), 'closing the last viewer clears the class');

    // Nesting, not swapping: the diff opens on top of the changed-file list, so
    // closing it uncovers the list — still an overlay, still no keybar. This is
    // why the list opts in too; exempting only the diff would drop the cover
    // onto a surface that is still open.
    await setHidden(['fb-gitview'], false);
    await setHidden(['fb-diffview'], false);
    assert(await setHidden(['fb-diffview'], true), 'closing a diff onto its still-open changed-file list keeps the class');
    assert(!(await setHidden(['fb-gitview'], true)), 'closing the list too clears the class');
  } catch (err) {
    console.error(`  ✗ data-landscape wiring errored: ${err.message}`);
    failures += 1;
    await page.evaluate((ids) => {
      for (const id of ids) document.getElementById(id).hidden = true;
    }, OPT_IN).catch(() => {});
  }

  // The cover itself, in a phone-landscape viewport.
  try {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(60);
    const cover = await page.evaluate(async () => {
      const el = document.getElementById('rotate-prompt');
      const read = () => getComputedStyle(el).display;
      const coarse = matchMedia('(pointer: coarse) and (max-height: 500px) and (orientation: landscape)').matches;
      const closed = read();
      document.getElementById('fb-viewer').hidden = false;
      await new Promise((r) => requestAnimationFrame(() => r()));
      const open = read();
      document.getElementById('fb-viewer').hidden = true;
      await new Promise((r) => requestAnimationFrame(() => r()));
      return { coarse, closed, open, restored: read() };
    });
    if (!cover.coarse) {
      // Same limitation as the keybar cap test: the query is scoped to touch
      // devices and a fine-pointer run can't match it. Assert the rule source.
      console.log('  • (pointer: coarse) not emulated — asserting the rule source instead');
      const css = await page.evaluate(async () => (await fetch('/style.css')).text());
      assert(
        /@media \(orientation: landscape\)[^{]*\{[\s\S]*?body\.viewer-landscape \.rotate-prompt\s*\{\s*display:\s*none/.test(css),
        'style.css suppresses .rotate-prompt for body.viewer-landscape inside the landscape query',
      );
    } else {
      assert(cover.closed === 'flex', `the cover shows in phone landscape with no viewer open (display: ${cover.closed})`);
      assert(cover.open === 'none', `an open viewer suppresses the cover (display: ${cover.open})`);
      assert(cover.restored === 'flex', `closing the viewer restores the cover (display: ${cover.restored})`);
    }
  } catch (err) {
    console.error(`  ✗ rotate-cover suppression errored: ${err.message}`);
    failures += 1;
  } finally {
    if (portraitViewport) await page.setViewportSize(portraitViewport).catch(() => {});
    await page.waitForTimeout(60);
  }

  // The Android half. screen.orientation.lock() is absent in this Chromium (and
  // on iOS), so the calls can only be asserted structurally — that they exist,
  // are paired with the overlay state, and are wrapped so a rejection from an
  // unsupported platform can't surface as an unhandled rejection.
  try {
    const src = await page.evaluate(async () => (await fetch('/')).text());
    assert(/screen\.orientation[\s\S]{0,200}?\.lock\('portrait'\)/.test(src), "the app locks 'portrait' at runtime");
    assert(/typeof so\.lock !== 'function'/.test(src), 'lock() is feature-detected before use');
    assert(/so\.lock\('portrait'\);[\s\S]{0,60}?catch\(\(\) => \{\}\)/.test(src), "lock()'s promise rejection is swallowed");
    assert(/if \(any\) unlockPortrait\(\); else lockPortrait\(\);/.test(src), 'an open viewer unlocks, the last close re-locks');
  } catch (err) {
    console.error(`  ✗ orientation-lock wiring errored: ${err.message}`);
    failures += 1;
  }
}

// Phase 4 regression fence (epic #49): kb-open ⇔ keybar pinned.
//
// The whole point of the first-party (native) migration is that the soft
// keyboard is tracked directly from the parent's `visualViewport` — no iframe,
// no postMessage arbitration. This fence fakes a keyboard by shrinking the
// visual viewport and asserts the production detector still (a) pins the keybar
// to the keyboard top (`.kb-open` + `--kb-bottom` > 0) when it opens and
// (b) collapses it (`--kb-bottom` → 0, `.kb-open` dropped) when it hides.
//
// It runs in both PWA-standalone and browser-tab display modes: the detector
// must NOT branch on display-mode, so the pin has to behave identically in
// both — if a future change reintroduces a mode-specific arbitration that
// strands the keybar in one mode, this catches it.
//
// Native-only: on the ttyd fallback the keyboard is reported via iframe
// postMessages we can't synthesize from the parent, so the fence is skipped.
async function runKeyboardFenceTests(page, backend) {
  console.log('\nkeyboard fence (kb-open ⇔ keybar pinned)');
  if (backend !== 'native') {
    console.log('  • skipping — ttyd tracks the keyboard via iframe postMessage, not the first-party visualViewport');
    return;
  }

  // Read a custom prop off #keybar and whether it carries .kb-open.
  const readKeybar = () => page.evaluate(() => {
    const kb = document.getElementById('keybar');
    return {
      kbOpen: kb.classList.contains('kb-open'),
      bottom: parseInt(getComputedStyle(kb).getPropertyValue('--kb-bottom') || '0', 10) || 0,
    };
  });

  // Drive the real visualViewport `resize` handler by overriding the read-only
  // height/offsetTop with getters, then dispatching the event the tracker listens on.
  const fakeViewport = (shrinkPx) => page.evaluate((px) => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, 'height', { configurable: true, get: () => window.innerHeight - px });
    Object.defineProperty(vv, 'offsetTop', { configurable: true, get: () => 0 });
    vv.dispatchEvent(new Event('resize'));
  }, shrinkPx);

  for (const mode of ['tab', 'standalone']) {
    // Force `(display-mode: standalone)` to match (or not) so both contexts run
    // through the same pin logic.
    await page.evaluate((m) => {
      const real = window.__realMatchMedia || (window.__realMatchMedia = window.matchMedia.bind(window));
      window.matchMedia = (q) => {
        if (/display-mode:\s*standalone/.test(q)) {
          const base = real(q);
          return {
            matches: m === 'standalone', media: q, onchange: null,
            addEventListener() {}, removeEventListener() {},
            addListener() {}, removeListener() {}, dispatchEvent: () => false,
            __proto__: base,
          };
        }
        return real(q);
      };
    }, mode);

    // (iOS has a keyboard for a focused field only.)
    await page.evaluate(() => nativeTerm.term.focus());
    await fakeViewport(300); // keyboard opens: viewport shrinks 300px
    const open = await readKeybar();
    assert(open.kbOpen, `[${mode}] keybar gets .kb-open when the keyboard opens`);
    assert(open.bottom > 100, `[${mode}] --kb-bottom tracks the keyboard height (got ${open.bottom}px)`);

    await fakeViewport(0); // keyboard hides: viewport restored
    const closed = await readKeybar();
    assert(!closed.kbOpen, `[${mode}] keybar drops .kb-open when the keyboard hides`);
    assert(closed.bottom === 0, `[${mode}] --kb-bottom collapses to 0 when the keyboard hides (got ${closed.bottom}px)`);
  }

  // Restore the real matchMedia so nothing downstream sees the override.
  await page.evaluate(() => { if (window.__realMatchMedia) window.matchMedia = window.__realMatchMedia; });
}

// C: native-terminal interaction tests — the grab (copy/paste) overlay and
// scroll-to-bottom, driven through the DOM against the first-party xterm. This
// is what the native cutover unblocked: with xterm no longer walled off in a
// cross-document iframe, we can read its buffer and exercise the real selection/
// copy/paste/scroll flows. Seeds deterministic scrollback into the currently-open
// session, uses a throwaway window as the paste destination, and tidies up after.
// Runs only on the native backend (the scroll assertions read the live xterm
// buffer; the grab overlay itself is backend-agnostic).
async function runNativeInteractionTests(page) {
  console.log('\nnative interaction (grab + scroll)');

  const sess = await page.evaluate(() => ({
    s: typeof currentSession !== 'undefined' ? currentSession : null,
    i: typeof currentIndex !== 'undefined' ? currentIndex : null,
  }));
  if (!sess.s || sess.i === null) {
    console.log('  • skipping — no open session');
    return;
  }
  const target = `${sess.s}:${sess.i}`;

  // Seed deterministic scrollback so grab has content and the viewport can
  // actually scroll off the bottom.
  await tmux('send-keys', '-t', target, 'for i in $(seq 1 120); do echo "grabline-$i"; done', 'Enter');
  await page
    .waitForFunction(
      () => {
        const t = typeof nativeTerm !== 'undefined' && nativeTerm.term;
        if (!t) return false;
        const b = t.buffer.active;
        for (let k = Math.max(0, b.length - 40); k < b.length; k++) {
          const ln = b.getLine(k);
          if (ln && ln.translateToString(true).includes('grabline-120')) return true;
        }
        return false;
      },
      { timeout: 8000 },
    )
    .catch(() => {});

  // --- grab overlay: /api/capture + render of the live pane ---
  try {
    await page.evaluate(() => openGrab());
    await page.waitForFunction(
      () => {
        const ov = document.getElementById('grab-overlay');
        return ov && !ov.hidden && document.querySelectorAll('#grab-lines .grab-line').length > 0;
      },
      { timeout: 8000 },
    );
    const grabbed = await page.evaluate(() =>
      typeof grabSelectedOrAll === 'function' ? grabSelectedOrAll() : '',
    );
    assert(/grabline-120/.test(grabbed), 'grab overlay captured the live pane (sees grabline-120)');
    const grablineCount = (grabbed.match(/grabline-\d+/g) || []).length;
    assert(grablineCount >= 20, `grab captured multi-line scrollback (${grablineCount} grabline-N rows)`);

    // --- copy: source text + "Copied" toast (+ best-effort clipboard read) ---
    await page.evaluate(() => document.getElementById('grab-copy').click());
    const copiedToast = await page
      .waitForFunction(
        () => {
          const c = document.getElementById('toast-container');
          return c && /Copied/i.test(c.textContent || '');
        },
        { timeout: 3000 },
      )
      .then(() => true)
      .catch(() => false);
    assert(copiedToast, 'Copy shows a "Copied" toast');
    const clip = await page.evaluate(async () => {
      try { return await navigator.clipboard.readText(); } catch (_) { return null; }
    });
    if (clip != null) {
      assert(/grabline-120/.test(clip), 'clipboard holds the copied capture');
    } else {
      console.log('  • clipboard read unavailable over http (copy verified via toast)');
    }

    // --- edge auto-scroll: hold the start handle at the top edge (#41) ---
    // Regression guard for the stalled-drag bug: the auto-scroll used to run
    // inline in the pointermove handler, so a finger held still in the top edge
    // zone (which emits NO further pointermove) nudged the container exactly
    // once and the selection stopped growing. We therefore dispatch pointerdown
    // + ONE pointermove into the zone and then deliberately send nothing more —
    // any further scrolling/extension can only come from the rAF loop.
    try {
      const setup = await page.evaluate(() => {
        const host = document.getElementById('grab-text');
        const els = Array.from(document.querySelectorAll('#grab-lines .grab-line'));
        if (!host || !els.length) return null;
        const r = host.getBoundingClientRect();
        // Last fully-visible line: selecting it leaves the whole capture above
        // the start handle to extend into.
        let pick = null;
        for (const el of els) {
          const lr = el.getBoundingClientRect();
          if (lr.top >= r.top && lr.bottom <= r.bottom) pick = parseInt(el.dataset.i, 10);
        }
        if (pick === null || isNaN(pick)) return null;
        grabSetSelection(pick, pick);
        return { pick, scrollTop: host.scrollTop, overflow: host.scrollHeight - host.clientHeight };
      });
      if (!setup || setup.scrollTop < 200) {
        console.log(`  • skipping edge auto-scroll — capture not tall enough (${JSON.stringify(setup)})`);
      } else {
        assert(setup.overflow > 200, `grab capture is taller than the overlay viewport (${setup.overflow}px of overflow)`);
        // Start the drag and make the single move into the top edge zone. The
        // state is read back synchronously, i.e. before any animation frame can
        // run — so this snapshot is the "one pointermove" baseline for both the
        // old inline behaviour and the new loop.
        const afterMove = await page.evaluate(() => {
          const host = document.getElementById('grab-text');
          const hs = document.getElementById('grab-handle-start');
          const r = host.getBoundingClientRect();
          const hr = hs.getBoundingClientRect();
          const base = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch', isPrimary: true };
          hs.dispatchEvent(new PointerEvent('pointerdown', {
            ...base, clientX: hr.left + hr.width / 2, clientY: hr.top + hr.height / 2,
          }));
          document.dispatchEvent(new PointerEvent('pointermove', {
            ...base, clientX: r.left + 40, clientY: r.top + 8, // inside the top edge zone
          }));
          return { scrollTop: host.scrollTop, start: grabSel.start, dragging: grabDrag };
        });
        assert(afterMove.dragging === 'start', 'pointerdown on the start handle begins a drag');
        // Now hold: no further pointer events at all.
        await page
          .waitForFunction(() => document.getElementById('grab-text').scrollTop === 0, { timeout: 6000 })
          .catch(() => {});
        const afterHold = await page.evaluate(() => ({
          scrollTop: document.getElementById('grab-text').scrollTop,
          start: grabSel.start,
        }));
        assert(
          afterHold.scrollTop < afterMove.scrollTop - 100,
          `holding the start handle at the top edge keeps auto-scrolling up (scrollTop ${afterMove.scrollTop} → ${afterHold.scrollTop})`,
        );
        assert(
          afterHold.start < afterMove.start,
          `holding the start handle keeps extending the selection upward (start line ${afterMove.start} → ${afterHold.start})`,
        );
        // Release, and confirm the loop lets go of the container.
        await page.evaluate(() => {
          document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
        });
        const settled = await page.evaluate(async () => {
          const host = document.getElementById('grab-text');
          host.scrollTop = 200;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return { scrollTop: host.scrollTop, dragging: grabDrag };
        });
        assert(
          settled.dragging === null && settled.scrollTop === 200,
          `pointerup ends the drag and stops the auto-scroll loop (${JSON.stringify(settled)})`,
        );
      }
    } catch (err) {
      console.error(`  ✗ edge auto-scroll check errored: ${err.message}`);
      failures += 1;
    }

    // --- paste round-trip: grabSendTo → POST /api/paste → lands in a pane ---
    // This is the "insert, don't paste" path the mobile UX depends on.
    const pasteWin = `e2e-paste-${process.pid}-${Date.now()}`;
    let pasteIdx = null;
    try {
      await newFixtureWindow(sess.s, pasteWin);
      const listing = await tmux('list-windows', '-t', sess.s, '-F', '#I #W');
      const m = listing.split('\n').find((l) => l.endsWith(' ' + pasteWin));
      pasteIdx = m ? m.split(' ')[0] : null;
      if (pasteIdx) {
        const marker = `paste-marker-${Date.now()}`;
        const ok = await page.evaluate(
          async ({ s, i, text }) => {
            try { await grabSendTo({ session: s, index: i }, text, false); return true; } catch (_) { return false; }
          },
          { s: sess.s, i: pasteIdx, text: marker },
        );
        assert(ok, 'grabSendTo POSTed /api/paste without error');
        // The marker has no whitespace, so normalise the capture before matching:
        // a freshly-spawned pane can wrap/redraw the pasted line across display
        // rows (which capture-pane emits as separate lines), and the prompt may
        // still be settling — retry briefly rather than racing a single read.
        let landed = false;
        let lastCap = '';
        for (let attempt = 0; attempt < 6 && !landed; attempt++) {
          await new Promise((r) => setTimeout(r, 200));
          lastCap = await tmux('capture-pane', '-t', `${sess.s}:${pasteIdx}`, '-p', '-S', '-6');
          if (lastCap.replace(/\s+/g, '').includes(marker)) landed = true;
        }
        assert(
          landed,
          `paste landed in destination pane (last line: "${lastCap.trim().split('\n').pop()}")`,
        );
      } else {
        console.log('  • skipping paste round-trip — could not create destination window');
      }
    } finally {
      if (pasteIdx) await tmux('kill-window', '-t', `${sess.s}:${pasteIdx}`).catch(() => {});
    }
  } catch (err) {
    console.error(`  ✗ grab suite errored: ${err.message}`);
    failures += 1;
  } finally {
    await page.evaluate(() => { if (typeof closeGrab === 'function') closeGrab(); }).catch(() => {});
  }

  // --- scroll / scroll-to-bottom ---
  // The native shell scroll is tmux copy-mode, NOT xterm's own buffer: tmux
  // repaints the pane in place, so xterm holds no tmux history (see the
  // nativeScrollStep comment in index.html). For a non-mouse-reporting shell,
  // nativeScrollStep('up') fires sendAction('line-up') → the server enters
  // copy-mode and scrolls the viewport; touchend fires 'scroll-exit' to return
  // to the live tail (the scroll-to-bottom). nativeScrollStep is closure-scoped,
  // so we drive sendAction (the global it calls) — the faithful shell path; the
  // touch gesture + mouse-reporting branch are a Tier-2 emulator check.
  try {
    const paneInMode = async () =>
      (await tmux('display-message', '-p', '-t', target, '#{pane_in_mode}')).trim();
    assert((await paneInMode()) === '0', 'pane starts on the live tail (not copy-mode)');

    await page.evaluate(() => sendAction('line-up'));
    await new Promise((r) => setTimeout(r, 250)); // copy-mode + the 50ms-deferred scroll-up
    assert((await paneInMode()) === '1', 'scroll-up enters tmux copy-mode (native shell scroll)');
    const pos = parseInt(
      (await tmux('display-message', '-p', '-t', target, '#{scroll_position}')).trim() || '0',
      10,
    );
    assert(pos > 0, `viewport scrolled up off the live tail (scroll_position=${pos})`);

    await page.evaluate(() => sendAction('scroll-exit'));
    await new Promise((r) => setTimeout(r, 200));
    assert((await paneInMode()) === '0', 'scroll-exit returns to the live tail (scroll-to-bottom)');
  } catch (err) {
    console.error(`  ✗ scroll suite errored: ${err.message}`);
    failures += 1;
  }

  // Tidy the seeded scrollback so it doesn't bleed into later steps.
  await tmux('send-keys', '-t', target, 'clear', 'Enter').catch(() => {});
}

// Verifies the Phase 1 key endpoints (key-esc/tab/up/down/left/right/ctrl-c)
// by spinning up a disposable tmux window, firing each key against it, and
// asserting the round-trip via capture-pane. The window is always killed,
// even on failure.
async function runKeyEndpointTests() {
  console.log('\nkey endpoints');
  const winName = `e2e-keytest-${process.pid}-${Date.now()}`;
  let idx = null;

  try {
    await newFixtureWindow(KEY_TEST_SESSION, winName);
  } catch (err) {
    console.log(`  • skipping — could not create throwaway window in ${KEY_TEST_SESSION}: ${err.message.split('\n')[0]}`);
    return;
  }

  try {
    const listing = await tmux('list-windows', '-t', KEY_TEST_SESSION, '-F', '#I #W');
    const match = listing.split('\n').find((l) => l.endsWith(' ' + winName));
    if (!match) throw new Error('throwaway window not found in list');
    idx = match.split(' ')[0];
    const target = `${KEY_TEST_SESSION}:${idx}`;
    console.log(`  • throwaway window ${target}`);
    await new Promise((r) => setTimeout(r, 200)); // shell prompt settle

    // Each Phase 1 + Phase 3 key endpoint must return 200.
    const allKeys = [
      'esc', 'tab', 'up', 'down', 'left', 'right', 'ctrl-c',
      // Phase 3 editing keys
      'home', 'end', 'del', 'ctrl-w', 'ctrl-u', 'ctrl-k',
    ];
    for (const key of allKeys) {
      const res = await fetch(`${URL}/api/action/${KEY_TEST_SESSION}/${idx}/key-${key}`, { method: 'POST' });
      assert(res.status === 200, `POST key-${key} → 200`);
    }

    // Unknown actions must be rejected.
    const bogus = await fetch(`${URL}/api/action/${KEY_TEST_SESSION}/${idx}/key-bogus`, { method: 'POST' });
    assert(bogus.status === 400, 'POST key-bogus → 400 (allowlist guard)');

    // Round-trip: interrupt a running foreground command via the API.
    //
    // Fired at a *running* `sleep` rather than at an idle prompt, because at an
    // idle prompt the "^C" echo is readline's, not the tty's — readline 6.3+
    // (Linux bash 5) prints it via rl_echo_signal_char(), readline 5.2 (macOS
    // bash 3.2) silently abandons the line, so the assertion was really testing
    // which bash the developer had (#125). With a foreground child the tty is in
    // canonical mode and ECHOCTL echoes the ^C itself, so both platforms agree —
    // and the interrupt's actual effect (the child dies, the shell takes the pane
    // back) becomes assertable, which is the property that matters anyway.
    await tmux('send-keys', '-t', target, 'sleep 30', 'Enter');
    await new Promise((r) => setTimeout(r, 500));
    const during = await tmux('display-message', '-p', '-t', target, '#{pane_current_command}');
    assert(during === 'sleep', `  a foreground command is running before the interrupt (got "${during}")`);
    await fetch(`${URL}/api/action/${KEY_TEST_SESSION}/${idx}/key-ctrl-c`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 400));
    const captured = await tmux('capture-pane', '-t', target, '-p', '-S', '-20');
    const afterIntr = await tmux('display-message', '-p', '-t', target, '#{pane_current_command}');
    assert(
      captured.includes('^C'),
      `Ctrl+C round-trip leaves ^C in pane (last line: "${captured.trim().split('\n').pop()}")`,
    );
    assert(afterIntr !== 'sleep', `  Ctrl+C actually interrupted the command (pane now runs "${afterIntr}")`);

    // --- Phase 2: chord endpoint ---
    console.log('\n  chord endpoint (Phase 2)');
    async function postChord(seq) {
      return fetch(`${URL}/api/key/${KEY_TEST_SESSION}/${idx}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seq }),
      });
    }

    for (const seq of ['S-Tab', 'C-r', 'Escape Escape', 'C-S-r']) {
      const r = await postChord(seq);
      assert(r.status === 200, `  chord "${seq}" → 200`);
    }

    // Malicious / malformed tokens must be rejected.
    // (Newlines in input are *not* tested as malicious — they get tokenized
    // as whitespace, and each token is then validated. Safe by design.)
    for (const bad of ['; rm -rf /', '../etc/passwd', '$(whoami)', '', 'a b c d e f g h i j']) {
      const r = await postChord(bad);
      assert(r.status === 400, `  chord "${bad}" → 400`);
    }
    const noBody = await fetch(`${URL}/api/key/${KEY_TEST_SESSION}/${idx}`, { method: 'POST' });
    assert(noBody.status === 400, '  empty body → 400');

    // Round-trip: Ctrl+R puts bash readline into reverse-i-search; capture
    // must contain "reverse-i-search". Clear the line first with Ctrl+U
    // to confirm both endpoints route through tmux correctly.
    await fetch(`${URL}/api/key/${KEY_TEST_SESSION}/${idx}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seq: 'C-u' }),
    });
    await new Promise((r) => setTimeout(r, 100));
    await postChord('C-r');
    await new Promise((r) => setTimeout(r, 300));
    const afterCtrlR = await tmux('capture-pane', '-t', target, '-p', '-S', '-5');
    assert(
      /reverse-i-search/i.test(afterCtrlR),
      `  Ctrl+R round-trip enters reverse-i-search (last line: "${afterCtrlR.trim().split('\n').pop()}")`,
    );
    // Get bash out of i-search before killing the window (clean exit).
    await postChord('C-g');

    // --- Phase 3: text-editing round-trip ---
    // Type "hello world" then fire Ctrl+W via the API. Bash readline should
    // delete the last word, leaving "hello " on the prompt.
    console.log('\n  text-editing (Phase 3)');
    await fetch(`${URL}/api/key/${KEY_TEST_SESSION}/${idx}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seq: 'C-e C-u' }), // clear any residual input, wherever the cursor is
    });
    await new Promise((r) => setTimeout(r, 100));
    await tmux('send-keys', '-t', target, 'hello world');
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${URL}/api/action/${KEY_TEST_SESSION}/${idx}/key-ctrl-w`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 250));
    const afterCtrlW = await tmux('capture-pane', '-t', target, '-p', '-S', '-5');
    const lastLine = afterCtrlW.trim().split('\n').pop();
    assert(
      /hello\s*$/.test(lastLine) && !/world/.test(lastLine),
      `  Ctrl+W deletes word — pane ends with "hello " (got "${lastLine}")`,
    );
    // Clean up the prompt before tearing down the window.
    await fetch(`${URL}/api/action/${KEY_TEST_SESSION}/${idx}/key-ctrl-u`, { method: 'POST' });

    // --- Phase 4 backlog: macro endpoint ---
    console.log('\n  macros (Phase 4)');
    async function postMacro(text) {
      return fetch(`${URL}/api/macro/${KEY_TEST_SESSION}/${idx}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
    }
    for (const t of ['/plan', '/clear', 'think hard about ', 'a'.repeat(200)]) {
      const r = await postMacro(t);
      assert(r.status === 200, `  macro "${t.length > 20 ? t.slice(0,18)+'…' : t}" → 200`);
    }
    for (const bad of ['', 'a'.repeat(201), 'has\x01control', 'has\x00null']) {
      const r = await postMacro(bad);
      assert(r.status === 400, `  macro "${bad.slice(0,18).replace(/[\x00-\x1F]/g, '?')}…" → 400`);
    }
    const macroNoBody = await fetch(`${URL}/api/macro/${KEY_TEST_SESSION}/${idx}`, { method: 'POST' });
    assert(macroNoBody.status === 400, '  macro empty body → 400');

    // Round-trip: send "/plan-test-xyz" and confirm it appears on the prompt.
    await fetch(`${URL}/api/action/${KEY_TEST_SESSION}/${idx}/key-ctrl-u`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 100));
    await postMacro('/plan-test-xyz');
    await new Promise((r) => setTimeout(r, 250));
    const afterMacro = await tmux('capture-pane', '-t', target, '-p', '-S', '-5');
    const macroLine = afterMacro.trim().split('\n').pop();
    assert(
      macroLine.includes('/plan-test-xyz'),
      `  macro round-trip — pane shows literal text (got "${macroLine}")`,
    );
    await fetch(`${URL}/api/action/${KEY_TEST_SESSION}/${idx}/key-ctrl-u`, { method: 'POST' });
  } catch (err) {
    console.error(`  ✗ key endpoint suite errored: ${err.message}`);
    failures += 1;
  } finally {
    if (idx) {
      await tmux('kill-window', '-t', `${KEY_TEST_SESSION}:${idx}`).catch(() => {});
    }
  }
}

// Image upload coverage. Hits /api/upload/:session/:index with a real PNG
// fixture (happy path), an adversarial filename (security: literal-mode
// send-keys must not interpret Enter/C-c), a text/plain body with .png
// extension (MIME rejection), and a HEIC fixture (byte-for-byte round-trip).
// Skipped tests: EXDEV regression (needs a tmpfs mount we don't control in
// CI), Manual mobile (out of band by nature).
async function runUploadTests() {
  console.log('\nimage upload');
  const winName = `e2e-uploadtest-${process.pid}-${Date.now()}`;
  let idx = null;

  try {
    await newFixtureWindow(KEY_TEST_SESSION, winName);
  } catch (err) {
    console.log(`  • skipping — could not create throwaway window in ${KEY_TEST_SESSION}: ${err.message.split('\n')[0]}`);
    return;
  }

  try {
    const listing = await tmux('list-windows', '-t', KEY_TEST_SESSION, '-F', '#I #W');
    const match = listing.split('\n').find((l) => l.endsWith(' ' + winName));
    if (!match) throw new Error('throwaway window not found in list');
    idx = match.split(' ')[0];
    const target = `${KEY_TEST_SESSION}:${idx}`;
    console.log(`  • throwaway window ${target}`);
    await new Promise((r) => setTimeout(r, 200));

    // Tiny but valid PNG (1x1 transparent). Generated once and reused.
    const PNG_BYTES = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    );
    // Minimal HEIC fixture: an arbitrary blob declared as image/heic by the
    // client. Server only checks the *MIME header* (per spec — no magic-byte
    // sniffing in v1), so any payload + Content-Type works for round-trip.
    const HEIC_BYTES = Buffer.concat([
      Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]),
      crypto.randomBytes(64),
    ]);

    async function postUpload(fileBuf, filename, mime) {
      const fd = new FormData();
      fd.append('file', new Blob([fileBuf], { type: mime }), filename);
      return fetch(`${URL}/api/upload/${KEY_TEST_SESSION}/${idx}`, {
        method: 'POST',
        body: fd,
      });
    }

    function clearPrompt() {
      return fetch(`${URL}/api/action/${KEY_TEST_SESSION}/${idx}/key-ctrl-u`, { method: 'POST' });
    }

    // --- Happy path ---
    await clearPrompt();
    await new Promise((r) => setTimeout(r, 100));
    const happyRes = await postUpload(PNG_BYTES, 'photo.png', 'image/png');
    assert(happyRes.status === 200, '  PNG upload → 200');
    const happyBody = await happyRes.json();
    assert(
      typeof happyBody.path === 'string' && happyBody.path.endsWith('.png'),
      `  response has .png path (got ${JSON.stringify(happyBody.path)})`,
    );
    assert(fs.existsSync(happyBody.path), `  file exists on disk (${happyBody.path})`);
    // Filename must be timestamp-hex.ext — original "photo.png" must be discarded.
    assert(
      /^\d+-[0-9a-f]+\.png$/.test(path.basename(happyBody.path)),
      `  saved as <timestamp>-<hex>.png (got ${path.basename(happyBody.path)})`,
    );
    await new Promise((r) => setTimeout(r, 250));
    const happyCap = await tmux('capture-pane', '-t', target, '-p', '-S', '-5');
    const happyLine = happyCap.trim().split('\n').pop();
    assert(
      happyLine.includes(happyBody.path),
      `  prompt contains path (last line: "${happyLine}")`,
    );
    // -N preserves trailing whitespace per cell (default capture-pane strips
    // it). tmux pads the line to pane width with spaces, so the assertion is
    // "path immediately followed by ≥1 space, not by another printable char".
    // NOTE: pExecFile's stdout already has any final newline preserved; we
    // intentionally bypass the trim() helper above (which would eat the very
    // trailing space we're trying to verify).
    const { stdout: happyCapN } = await pExecFile(
      'tmux', ['capture-pane', '-t', target, '-p', '-N', '-S', '-5'],
    );
    const pathRe = new RegExp(
      happyBody.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' '
    );
    assert(
      pathRe.test(happyCapN),
      `  trailing space present after path in pane (capture: ${JSON.stringify(happyCapN.split('\n').filter(Boolean).slice(-2))})`,
    );

    // --- Adversarial filename ---
    // Filename contains shell metacharacters, tmux key tokens (Enter, C-c),
    // and embedded newlines. The literal-mode send-keys defense must:
    //   (a) save with a sanitized hex name
    //   (b) NOT interpret Enter (line stays unsubmitted)
    //   (c) NOT interpret C-c (no ^C in pane)
    //   (d) leave the session alive
    await clearPrompt();
    await new Promise((r) => setTimeout(r, 100));
    const evil = '"; tmux kill-session #\'\nEnter\nC-c.png';
    const evilRes = await postUpload(PNG_BYTES, evil, 'image/png');
    assert(evilRes.status === 200, '  adversarial filename → 200');
    const evilBody = await evilRes.json();
    assert(
      /^\d+-[0-9a-f]+\.png$/.test(path.basename(evilBody.path)),
      `  adversarial name discarded (saved as ${path.basename(evilBody.path)})`,
    );
    await new Promise((r) => setTimeout(r, 250));
    const evilCap = await tmux('capture-pane', '-t', target, '-p', '-S', '-10');
    const evilLines = evilCap.trim().split('\n');
    const evilLastLine = evilLines[evilLines.length - 1];
    assert(
      evilLastLine.includes(evilBody.path),
      `  prompt contains literal path (last line: "${evilLastLine}")`,
    );
    assert(!/\^C/.test(evilLastLine), `  no ^C interpretation (last line: "${evilLastLine}")`);
    // Session must still be alive after the adversarial request.
    let stillAlive = false;
    try {
      await tmux('has-session', '-t', KEY_TEST_SESSION);
      stillAlive = true;
    } catch (_) {}
    assert(stillAlive, '  session still alive after adversarial upload');

    // --- MIME rejection ---
    await clearPrompt();
    const uploadDir = path.dirname(happyBody.path);
    const beforeFiles = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir).length : 0;
    const rejectRes = await postUpload(Buffer.from('not an image'), 'fake.png', 'text/plain');
    assert(rejectRes.status === 415, `  text/plain → 415 (got ${rejectRes.status})`);
    // Multer's diskStorage cleans up on fileFilter rejection, so the count
    // must be exactly equal — any extra file indicates a partial-write leak.
    const afterFiles = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir).length : 0;
    assert(
      afterFiles === beforeFiles,
      `  no file persisted after rejected upload (before=${beforeFiles}, after=${afterFiles})`,
    );

    // --- Size limit (413) ---
    // Send a body larger than the default 10 MiB cap. If the user has
    // configured UPLOAD_MAX_BYTES higher, this test would falsely pass
    // (no rejection); 11 MiB is reliably over the default.
    await clearPrompt();
    const oversizeBuf = Buffer.alloc(11 * 1024 * 1024, 0);
    const sizeRes = await postUpload(oversizeBuf, 'big.png', 'image/png');
    assert(sizeRes.status === 413, `  oversize body → 413 (got ${sizeRes.status})`);

    // --- HEIC round-trip (byte-for-byte) ---
    await clearPrompt();
    await new Promise((r) => setTimeout(r, 100));
    const heicRes = await postUpload(HEIC_BYTES, 'IMG_0001.HEIC', 'image/heic');
    assert(heicRes.status === 200, '  HEIC upload → 200');
    const heicBody = await heicRes.json();
    assert(
      typeof heicBody.path === 'string' && heicBody.path.endsWith('.heic'),
      `  response has .heic path (got ${JSON.stringify(heicBody.path)})`,
    );
    const heicSaved = fs.readFileSync(heicBody.path);
    assert(
      heicSaved.equals(HEIC_BYTES),
      `  HEIC bytes round-trip unchanged (${heicSaved.length} vs ${HEIC_BYTES.length})`,
    );

    // --- Skipped tests (documented) ---
    // EXDEV regression: requires mounting /tmp as tmpfs in a clean container,
    // which the e2e suite doesn't control. The fix (multer dest = UPLOAD_DIR)
    // is structural — no cross-filesystem rename is ever attempted. Covered
    // by code review rather than runtime.
    // Manual mobile (photo on phone over Tailscale, <5s round-trip): can't
    // be automated in this harness.
    console.log('  • skipped: EXDEV regression (structural; no cross-fs rename in v1)');
    console.log('  • skipped: manual mobile round-trip (out of band)');

    // Clean up the prompt before the window is killed.
    await clearPrompt();
  } catch (err) {
    console.error(`  ✗ upload suite errored: ${err.message}`);
    failures += 1;
  } finally {
    if (idx) {
      await tmux('kill-window', '-t', `${KEY_TEST_SESSION}:${idx}`).catch(() => {});
    }
  }
}

// ---- 3D model fixtures (#47) --------------------------------------------
// One tiny hand-built model per format the viewer claims to support, plus the
// two adjacent cases it must REFUSE legibly. Built here rather than committed as
// binaries: a .glb or .3mf blob in the repo is unreviewable, whereas the JSON and
// XML below say exactly what they are — and a generated fixture can't rot into a
// stub that still "passes" while parsing to nothing.
//
// Every fixture is the same unit cube — 8 vertices, 12 triangles — so the
// expected bounding box (1x1x1) and vertex counts are checkable by eye.

// Vertices of the unit cube, then the 12 triangles that close it (vertex
// indices, counter-clockwise seen from outside).
const CUBE_VERTS = [
  [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
  [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1],
];
const CUBE_TRIS = [
  [0, 2, 1], [0, 3, 2], // z = 0
  [4, 5, 6], [4, 6, 7], // z = 1
  [0, 1, 5], [0, 5, 4], // y = 0
  [1, 2, 6], [1, 6, 5], // x = 1
  [2, 3, 7], [2, 7, 6], // y = 1
  [3, 0, 4], [3, 4, 7], // x = 0
];
const CUBE_INDEX_COUNT = CUBE_TRIS.length * 3; // 36

// ASCII STL. Zeroed facet normals on purpose — plenty of real exporters emit
// them, and the viewer's flatShading is what makes that render correctly anyway.
function buildAsciiStl() {
  let out = 'solid cube\n';
  for (const tri of CUBE_TRIS) {
    out += '  facet normal 0 0 0\n    outer loop\n';
    for (const i of tri) out += `      vertex ${CUBE_VERTS[i].join(' ')}\n`;
    out += '    endloop\n  endfacet\n';
  }
  return Buffer.from(out + 'endsolid cube\n');
}

// Wavefront OBJ, carrying `mtllib` + `usemtl` deliberately: the viewer does not
// fetch the .mtl, and the note it raises about that is asserted.
function buildObj() {
  let out = '# uptelier e2e fixture: unit cube\nmtllib cube.mtl\no cube\n';
  for (const v of CUBE_VERTS) out += `v ${v.join(' ')}\n`;
  out += 'usemtl grey\n';
  for (const tri of CUBE_TRIS) out += `f ${tri.map((i) => i + 1).join(' ')}\n`; // OBJ is 1-based
  return Buffer.from(out);
}

function plyHeader(format) {
  return 'ply\n'
    + `format ${format} 1.0\n`
    + 'comment uptelier e2e fixture: unit cube\n'
    + `element vertex ${CUBE_VERTS.length}\n`
    + 'property float x\nproperty float y\nproperty float z\n'
    + `element face ${CUBE_TRIS.length}\n`
    + 'property list uchar int vertex_index\n'
    + 'end_header\n';
}

function buildAsciiPly() {
  let out = plyHeader('ascii');
  for (const v of CUBE_VERTS) out += `${v.join(' ')}\n`;
  for (const tri of CUBE_TRIS) out += `3 ${tri.join(' ')}\n`;
  return Buffer.from(out);
}

// Binary little-endian PLY — a genuinely different branch of PLYLoader, and what
// a 3D scanner actually emits. Vertices are 3 float32; each face is a uchar count
// followed by 3 int32 indices.
function buildBinaryPly() {
  const header = Buffer.from(plyHeader('binary_little_endian'));
  const verts = Buffer.alloc(CUBE_VERTS.length * 12);
  CUBE_VERTS.forEach((v, i) => {
    verts.writeFloatLE(v[0], i * 12);
    verts.writeFloatLE(v[1], i * 12 + 4);
    verts.writeFloatLE(v[2], i * 12 + 8);
  });
  const faces = Buffer.alloc(CUBE_TRIS.length * 13);
  CUBE_TRIS.forEach((tri, i) => {
    const off = i * 13;
    faces.writeUInt8(3, off);
    faces.writeInt32LE(tri[0], off + 1);
    faces.writeInt32LE(tri[1], off + 5);
    faces.writeInt32LE(tri[2], off + 9);
  });
  return Buffer.concat([header, verts, faces]);
}

// A .3mf is an OPC package, i.e. a zip, so building one needs a zip writer.
// Store-only (no deflate): the payload is a few hundred bytes, and fflate's
// unzipSync reads stored entries fine. Thirty lines here keeps the 3MF parts
// below readable as XML instead of an opaque base64 literal.
function crc32(buf) {
  let crc = ~0;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (~crc) >>> 0;
}

function zipStore(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);  // local file header signature
    local.writeUInt16LE(20, 4);          // version needed
    local.writeUInt16LE(0, 6);           // flags
    local.writeUInt16LE(0, 8);           // method: store
    local.writeUInt32LE(0, 10);          // mtime/mdate — zeroed, so builds are identical
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);          // extra field length
    nameBuf.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0); // central directory signature
    central.writeUInt16LE(20, 4);         // version made by
    central.writeUInt16LE(20, 6);         // version needed
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);    // offset of this entry's local header
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);       // end of central directory
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

// 3MF: the three parts 3MFLoader looks for — the content types, the package
// relationships (which is how it finds the model), and the model itself.
function build3mf() {
  const vertices = CUBE_VERTS.map((v) => `      <vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join('\n');
  const triangles = CUBE_TRIS.map((t) => `      <triangle v1="${t[0]}" v2="${t[1]}" v3="${t[2]}"/>`).join('\n');
  const model = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n'
    + ' <resources>\n'
    + '  <object id="1" type="model">\n'
    + '   <mesh>\n'
    + '    <vertices>\n' + vertices + '\n    </vertices>\n'
    + '    <triangles>\n' + triangles + '\n    </triangles>\n'
    + '   </mesh>\n'
    + '  </object>\n'
    + ' </resources>\n'
    + ' <build><item objectid="1"/></build>\n'
    + '</model>\n';
  const contentTypes = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
    + ' <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n'
    + ' <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n'
    + '</Types>\n';
  const rels = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
    + ' <Relationship Id="rel0" Target="/3D/3dmodel.model"'
    + ' Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n'
    + '</Relationships>\n';
  return zipStore([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes) },
    { name: '_rels/.rels', data: Buffer.from(rels) },
    { name: '3D/3dmodel.model', data: Buffer.from(model) },
  ]);
}

// The cube as a glTF buffer: 8 VEC3 float positions (96 B) then 36 uint16 indices
// (72 B). 168 B total, already 4-byte aligned.
function gltfBuffer() {
  const positions = Buffer.alloc(CUBE_VERTS.length * 12);
  CUBE_VERTS.forEach((v, i) => {
    positions.writeFloatLE(v[0], i * 12);
    positions.writeFloatLE(v[1], i * 12 + 4);
    positions.writeFloatLE(v[2], i * 12 + 8);
  });
  const indices = Buffer.alloc(CUBE_INDEX_COUNT * 2);
  CUBE_TRIS.flat().forEach((idx, i) => indices.writeUInt16LE(idx, i * 2));
  return {
    buffer: Buffer.concat([positions, indices]),
    positionsLength: positions.length,
    indicesLength: indices.length,
  };
}

// The shared glTF 2.0 document. `bufferUri` is what goes in buffers[0].uri:
// undefined for a .glb (the payload is the GLB's own BIN chunk), a data: URI for
// a self-contained .gltf, or a filename for the external-reference case the
// viewer must refuse. Accessor min/max are required by spec for POSITION.
function gltfJson(bufferUri, extra) {
  const { buffer, positionsLength, indicesLength } = gltfBuffer();
  const json = {
    asset: { version: '2.0', generator: 'uptelier-e2e' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'cube' }],
    meshes: [{ name: 'cube', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: CUBE_VERTS.length, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 1] },
      { bufferView: 1, componentType: 5123, count: CUBE_INDEX_COUNT, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positionsLength, target: 34962 },
      { buffer: 0, byteOffset: positionsLength, byteLength: indicesLength, target: 34963 },
    ],
    buffers: [{ byteLength: buffer.length }],
  };
  if (bufferUri) json.buffers[0].uri = bufferUri;
  return { json: Object.assign(json, extra || {}), buffer };
}

// GLB container: 12-byte header, then the JSON chunk (space-padded to 4) and the
// BIN chunk (zero-padded to 4). Self-containment is the whole reason .glb is the
// glTF flavour the viewer supports.
function buildGlb(extra) {
  const { json, buffer } = gltfJson(undefined, extra);
  let jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  if (jsonBuf.length % 4) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(4 - (jsonBuf.length % 4), 0x20)]);
  let binBuf = buffer;
  if (binBuf.length % 4) binBuf = Buffer.concat([binBuf, Buffer.alloc(4 - (binBuf.length % 4), 0)]);

  const header = Buffer.alloc(12);
  header.write('glTF', 0, 'ascii');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + binBuf.length, 8);
  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonBuf.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4); // 'JSON'
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binBuf.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);  // 'BIN\0'
  return Buffer.concat([header, jsonHeader, jsonBuf, binHeader, binBuf]);
}

// .gltf with every byte inlined as a data: URI — the self-contained subset the
// viewer does render.
function buildEmbeddedGltf() {
  const { buffer } = gltfBuffer();
  const { json } = gltfJson('data:application/octet-stream;base64,' + buffer.toString('base64'));
  return Buffer.from(JSON.stringify(json, null, 1) + '\n');
}

// .gltf pointing at a sibling .bin — the common case a one-file endpoint cannot
// serve, which must be refused with a message naming the file it wanted.
function buildExternalGltf() {
  const { json } = gltfJson('cube.bin');
  return Buffer.from(JSON.stringify(json, null, 1) + '\n');
}

// A .glb that *requires* Draco. The geometry is left uncompressed on purpose —
// the point is the pre-flight refusal, which happens before any decoding, and
// without it GLTFLoader dies on a null decoder with an unreadable TypeError.
function buildDracoGlb() {
  return buildGlb({
    extensionsUsed: ['KHR_draco_mesh_compression'],
    extensionsRequired: ['KHR_draco_mesh_compression'],
  });
}

// Keyed by the filename the viewer sees, because the extension is what selects
// the loader. Used twice: written into the file-browser fixture dir (classify +
// /raw assertions) and handed to the in-browser parser (geometry assertions).
const MODEL_FIXTURES = {
  'cube.stl': buildAsciiStl(),
  'cube.obj': buildObj(),
  'cube.ply': buildAsciiPly(),
  'cube-binary.ply': buildBinaryPly(),
  'cube.3mf': build3mf(),
  'cube.glb': buildGlb(),
  'embedded.gltf': buildEmbeddedGltf(),
  'external.gltf': buildExternalGltf(),
  'draco.glb': buildDracoGlb(),
};

// Verifies the file-browser endpoints against a throwaway tmux window rooted
// at a fixture directory. The security cases (traversal, symlink escape, secret
// deny-list) are the point of this suite — they assert the realpath jail and
// deny-list actually hold. The window + fixtures are always torn down.
async function runFileBrowserTests() {
  console.log('\nfile browser');
  const winName = `e2e-fbtest-${process.pid}-${Date.now()}`;
  let idx = null;
  let fixtureDir = null;
  let outsideDir = null;   // a sibling of the jail root, for the traversal case
  let outsideRel = null;   // ../<sibling>/outside.txt, as the client would send it

  try {
    // Fixtures first, so the window's cwd already contains them when listed.
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-fbtest-'));
    const realFixture = fs.realpathSync(fixtureDir);
    // A sibling of the jail root, holding a file that exists. This is the
    // traversal target that can assert a hard 403 on every platform — see the
    // path-traversal block below for why /etc/passwd cannot (#125).
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-fboutside-'));
    fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'must never be served');
    outsideRel = path.join('..', path.basename(fs.realpathSync(outsideDir)), 'outside.txt');
    const PNG_BYTES = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    );
    const STL_BYTES = MODEL_FIXTURES['cube.stl'];
    fs.writeFileSync(path.join(fixtureDir, 'a.txt'), 'hello world');
    fs.writeFileSync(path.join(fixtureDir, 'img.png'), PNG_BYTES);
    fs.writeFileSync(path.join(fixtureDir, 'model.stl'), STL_BYTES);
    // Every 3D format the viewer supports (#47), under the names the browser-side
    // geometry assertions use, so classification and content type are checked
    // against the same bytes that were proven to parse.
    for (const [name, bytes] of Object.entries(MODEL_FIXTURES)) {
      fs.writeFileSync(path.join(fixtureDir, name), bytes);
    }
    // The .obj's material library. Text, not model: the 3D viewer deliberately
    // doesn't load it, so the <pre> viewer is the only place its contents show up.
    fs.writeFileSync(path.join(fixtureDir, 'cube.mtl'), 'newmtl grey\nKd 0.6 0.64 0.7\n');
    // CAD files have a viewer of their own. AMF and FBX have none and must stay
    // `other` — a download is honest, a viewer that opens them blank is not.
    for (const name of ['part.step', 'part.iges', 'part.amf', 'scene.fbx']) {
      fs.writeFileSync(path.join(fixtureDir, name), 'not a supported 3D format\n');
    }
    fs.writeFileSync(path.join(fixtureDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    fs.writeFileSync(path.join(fixtureDir, 'big.txt'), Buffer.alloc(2 * 1024 * 1024, 0x61)); // 2 MiB > 1 MiB inline cap
    // Verilog: human-readable text with an extension NOT in TEXT_EXT, so it
    // classifies as 'other' yet must still preview via the text/hex viewer's
    // ?view=1 path. (TapeWright emits these.)
    const VERILOG_BYTES = Buffer.from('module tt_um_i2c;\n  wire scl;\nendmodule\n');
    fs.writeFileSync(path.join(fixtureDir, 'tt_um_i2c.v'), VERILOG_BYTES);
    // Genuine binary: a NUL byte makes it sniff as binary, but ?view=1 must still
    // serve the bytes inline (the viewer defaults it to Hex client-side).
    const BIN_BYTES = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x7f, 0x00, 0x42]);
    fs.writeFileSync(path.join(fixtureDir, 'blob.bin'), BIN_BYTES);
    // KiCad. A board + its schematic + project file: the three extensions the
    // vendored KiCanvas viewer can render, so they must go to the 'ecad' viewer and
    // stream inline for it to fetch. Real (if tiny) s-expressions rather than
    // stubs, so the classification test can't drift away from parseable input.
    const KICAD_PCB_BYTES = Buffer.from(
      '(kicad_pcb (version 20221018) (generator uptelier-e2e)\n'
      + '  (general (thickness 1.6))\n'
      + '  (paper "A4")\n'
      + '  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))\n'
      + '  (net 0 "")\n'
      + '  (gr_line (start 100 100) (end 150 100) (layer "Edge.Cuts") (width 0.05))\n'
      + ')\n',
    );
    const KICAD_SCH_BYTES = Buffer.from(
      '(kicad_sch (version 20230121) (generator uptelier-e2e)\n'
      + '  (paper "A4")\n'
      + '  (lib_symbols)\n'
      + ')\n',
    );
    fs.writeFileSync(path.join(fixtureDir, 'board.kicad_pcb'), KICAD_PCB_BYTES);
    fs.writeFileSync(path.join(fixtureDir, 'board.kicad_sch'), KICAD_SCH_BYTES);
    fs.writeFileSync(path.join(fixtureDir, 'board.kicad_pro'), '{"meta":{"version":1}}\n');
    // Legacy KiCad (<=5). Text, so it must still open in the code viewer — but
    // NOT 'ecad', because KiCanvas is KiCad 6+ only and would render it blank.
    // This asymmetry is the whole reason legacy extensions sit in TEXT_EXT.
    fs.writeFileSync(path.join(fixtureDir, 'legacy.sch'), 'EESchema Schematic File Version 4\n$EndSCHEMATC\n');
    fs.writeFileSync(path.join(fixtureDir, 'legacy.pro'), '[general]\nversion=1\n');
    // Footprint/symbol libs are KiCad text the viewer can't render standalone.
    fs.writeFileSync(path.join(fixtureDir, 'lib.kicad_mod'), '(footprint "x" (layer "F.Cu"))\n');

    // A quote in the name would break an HTML attribute if the client ever put
    // filenames in attributes — guard that the server lists it cleanly.
    const trickyName = 'we"ird.txt';
    fs.writeFileSync(path.join(fixtureDir, trickyName), 'x');
    fs.mkdirSync(path.join(fixtureDir, 'sub'));
    fs.writeFileSync(path.join(fixtureDir, '.env'), 'SECRET=should-never-be-served');
    fs.mkdirSync(path.join(fixtureDir, '.ssh'));
    fs.writeFileSync(path.join(fixtureDir, '.ssh', 'id_rsa'), 'PRIVATE KEY');
    try { fs.symlinkSync('/etc', path.join(fixtureDir, 'evil')); } catch (_) { /* symlink test will be skipped */ }

    try {
      await newFixtureWindow(KEY_TEST_SESSION, winName, fixtureDir);
    } catch (err) {
      console.log(`  • skipping — could not create throwaway window in ${KEY_TEST_SESSION}: ${err.message.split('\n')[0]}`);
      return;
    }

    const listing = await tmux('list-windows', '-t', KEY_TEST_SESSION, '-F', '#I #W');
    const match = listing.split('\n').find((l) => l.endsWith(' ' + winName));
    if (!match) throw new Error('throwaway window not found in list');
    idx = match.split(' ')[0];
    const base = `${URL}/api/files/${KEY_TEST_SESSION}/${idx}`;
    console.log(`  • throwaway window ${KEY_TEST_SESSION}:${idx} rooted at ${realFixture}`);
    await new Promise((r) => setTimeout(r, 200));

    const listRes = await fetch(base);
    assert(listRes.status === 200, `  list root → 200 (got ${listRes.status})`);
    const listBody = await listRes.json();
    assert(listBody.root === realFixture, `  root is the window cwd (got ${listBody.root})`);
    assert(listBody.parent === null, '  root listing has parent === null (no path above root)');
    const byName = Object.fromEntries((listBody.entries || []).map((e) => [e.name, e]));
    assert(byName['a.txt'] && byName['a.txt'].kind === 'text', '  a.txt listed as text');
    assert(byName['img.png'] && byName['img.png'].kind === 'image', '  img.png listed as image');
    // kind 'view' comes with the name of the viewer (lib/viewer-types.js).
    const goesTo = (name, viewer) => !!byName[name] && byName[name].kind === 'view' && byName[name].viewer === viewer;
    assert(goesTo('model.stl', 'mesh'), '  model.stl goes to the mesh viewer');
    // Every extension routed to the mesh viewer (#47) — including the two
    // that will be refused *by the viewer* with an explanation, which is still a
    // better outcome than a download for a file the phone can't open.
    for (const name of Object.keys(MODEL_FIXTURES)) {
      assert(goesTo(name, 'mesh'), `  ${name} goes to the mesh viewer`);
    }
    assert(byName['cube.mtl'] && byName['cube.mtl'].kind === 'text',
      '  cube.mtl listed as text, NOT a mesh (the viewer never loads it; the <pre> viewer does)');
    for (const name of ['part.step', 'part.iges']) assert(goesTo(name, 'cad'), `  ${name} goes to the CAD viewer`);
    assert(goesTo('icon.svg', 'svg'), '  icon.svg goes to the SVG viewer');
    // The boundary asserted from the other side: no loader, no viewer.
    for (const name of ['part.amf', 'scene.fbx']) {
      assert(byName[name] && byName[name].kind === 'other',
        `  ${name} listed as other (no loader — a download beats a blank canvas)`);
    }
    assert(goesTo('board.kicad_pcb', 'ecad'), '  board.kicad_pcb goes to the KiCad viewer');
    assert(goesTo('board.kicad_sch', 'ecad'), '  board.kicad_sch goes to the KiCad viewer');
    assert(goesTo('board.kicad_pro', 'ecad'), '  board.kicad_pro goes to the KiCad viewer');
    // The KiCad-6+-only boundary, asserted from both sides.
    assert(byName['legacy.sch'] && byName['legacy.sch'].kind === 'text', '  legacy.sch listed as text, NOT ecad (KiCanvas cannot parse KiCad <=5)');
    assert(byName['legacy.pro'] && byName['legacy.pro'].kind === 'text', '  legacy.pro listed as text, NOT ecad');
    assert(byName['lib.kicad_mod'] && byName['lib.kicad_mod'].kind === 'text', '  lib.kicad_mod listed as text (viewer renders board/sch/project only)');
    assert(byName['tt_um_i2c.v'] && byName['tt_um_i2c.v'].kind === 'other', '  tt_um_i2c.v listed (kind other — previews via sniffing, not the allowlist)');
    assert(byName['blob.bin'] && byName['blob.bin'].kind === 'other', '  blob.bin listed as other');
    assert(byName['sub'] && byName['sub'].type === 'dir', '  sub listed as dir');
    assert(byName[trickyName] && byName[trickyName].kind === 'text', '  filename with a quote is listed cleanly');
    assert(!byName['.env'], '  .env hidden from listing');
    assert(!byName['.ssh'], '  .ssh hidden from listing');
    assert(!byName['evil'], '  escaping symlink hidden from listing');

    // --- Path traversal (security-critical) ---
    //
    // The escape that pins 403 is the one aimed at the SIBLING dir, because that
    // target provably exists on every platform: realpathSync resolves it, so the
    // request is rejected by the prefix check — the jail proper — and the code is
    // deterministic. `../../../../etc/passwd` cannot pin one, and used to make
    // the suite fail on macOS for a reason that had nothing to do with the jail
    // (#125): resolveJailed rejects either by realpathSync throwing (404) or by
    // the prefix check (403), and which one fires depends on how deep the temp
    // dir sits. Linux mkdtemp gives /tmp/hb-fbtest-X, so ../../../../etc/passwd
    // lands on the real /etc/passwd → exists → 403; macOS gives
    // /private/var/folders/…/T/hb-fbtest-X, so it lands on a path that does not
    // exist → ENOENT → 404. The file is not served either way, which is the
    // property under test, so that case now asserts the property.
    const travSibling = await fetch(`${base}/raw?path=${encodeURIComponent(outsideRel)}`);
    assert(travSibling.status === 403, `  raw ${outsideRel} (existing dir outside the root) → 403 (got ${travSibling.status})`);
    const travRel = await fetch(`${base}/raw?path=${encodeURIComponent('../../../../etc/passwd')}`);
    const travRelBody = await travRel.text();
    assert(
      travRel.status === 403 || travRel.status === 404,
      `  raw ../../etc/passwd rejected (403 outside the jail, 404 when it resolves to nothing; got ${travRel.status})`,
    );
    assert(!/root:/.test(travRelBody), '  raw ../../etc/passwd serves no file content');
    const travAbs = await fetch(`${base}/raw?path=${encodeURIComponent('/etc/passwd')}`);
    assert(travAbs.status === 400, `  raw /etc/passwd (absolute) → 400 (got ${travAbs.status})`);
    const travList = await fetch(`${base}?path=${encodeURIComponent('../../..')}`);
    assert(travList.status === 403, `  list ../../.. → 403 (got ${travList.status})`);
    const listSibling = await fetch(`${base}?path=${encodeURIComponent(path.dirname(outsideRel))}`);
    assert(listSibling.status === 403, `  list the sibling dir → 403 (got ${listSibling.status})`);

    // --- Symlink escape ---
    if (fs.existsSync(path.join(fixtureDir, 'evil'))) {
      const symRes = await fetch(`${base}/raw?path=${encodeURIComponent('evil/passwd')}`);
      assert(symRes.status === 403, `  raw evil/passwd (symlink to /etc) → 403 (got ${symRes.status})`);
    } else {
      console.log('  • skipped: symlink escape (could not create symlink)');
    }

    // --- Secret deny-list ---
    const envRes = await fetch(`${base}/raw?path=${encodeURIComponent('.env')}`);
    assert(envRes.status === 403, `  raw .env → 403 (got ${envRes.status})`);
    const keyRes = await fetch(`${base}/raw?path=${encodeURIComponent('.ssh/id_rsa')}`);
    assert(keyRes.status === 403, `  raw .ssh/id_rsa → 403 (got ${keyRes.status})`);

    // --- Raw image (inline) ---
    const imgRes = await fetch(`${base}/raw?path=img.png`);
    assert(imgRes.status === 200, `  raw img.png → 200 (got ${imgRes.status})`);
    assert((imgRes.headers.get('content-type') || '').startsWith('image/png'), `  img.png served as image/png (got ${imgRes.headers.get('content-type')})`);
    assert(imgRes.headers.get('x-content-type-options') === 'nosniff', '  img.png has nosniff header');

    // --- SVG never served as image/svg+xml (no script execution): the viewer
    // gets it as bytes ---
    const svgRes = await fetch(`${base}/raw?path=icon.svg`);
    assert(svgRes.status === 200, `  raw icon.svg → 200 (got ${svgRes.status})`);
    const svgType = svgRes.headers.get('content-type') || '';
    assert(svgType === 'application/octet-stream' && svgRes.headers.get('x-content-type-options') === 'nosniff', `  icon.svg served as inert bytes, not svg (got ${svgType})`);

    // --- STL inline (3D viewer fetches the bytes; byte-for-byte) ---
    // STL is now served inline so the in-browser three.js viewer can fetch it;
    // the 50 MiB FILEBROWSER_MODEL_MAX cap is not exercised here (would need a
    // 50 MiB fixture). Whatever goes to a viewer is served as bytes under nosniff,
    // which no browser opens as a page or runs.
    const stlRes = await fetch(`${base}/raw?path=model.stl`);
    assert(stlRes.status === 200, `  raw model.stl → 200 (got ${stlRes.status})`);
    assert((stlRes.headers.get('content-type') || '') === 'application/octet-stream', `  model.stl served inline as bytes (got ${stlRes.headers.get('content-type')})`);
    assert(!/attachment/.test(stlRes.headers.get('content-disposition') || ''), `  model.stl served inline, not attachment (got ${stlRes.headers.get('content-disposition')})`);
    assert(stlRes.headers.get('x-content-type-options') === 'nosniff', '  model.stl has nosniff header');
    const stlBack = Buffer.from(await stlRes.arrayBuffer());
    assert(stlBack.equals(STL_BYTES), `  model.stl bytes round-trip unchanged (${stlBack.length} vs ${STL_BYTES.length})`);

    // --- STL download fallback (Download button / over-cap path → attachment) ---
    const stlDl = await fetch(`${base}/raw?path=model.stl&download=1`);
    assert(stlDl.status === 200, `  model.stl download → 200 (got ${stlDl.status})`);
    assert((stlDl.headers.get('content-type') || '') === 'application/octet-stream', `  model.stl download served as octet-stream (got ${stlDl.headers.get('content-type')})`);
    assert(/attachment/.test(stlDl.headers.get('content-disposition') || ''), `  model.stl download forced to attachment (got ${stlDl.headers.get('content-disposition')})`);
    assert(Buffer.from(await stlDl.arrayBuffer()).equals(STL_BYTES), '  model.stl download bytes round-trip unchanged');

    // --- Every other model format inline (#47) ---
    // Same contract as STL, per extension: inert bytes,
    // inline (never an attachment), nosniff, and byte-identical. The binary
    // containers (.glb, .3mf) are the ones worth pinning — a stream that mangles
    // a byte turns into a parse error the user reads as "the file is broken".
    for (const [name, bytes] of Object.entries(MODEL_FIXTURES)) {
      if (name === 'cube.stl') continue; // covered above via model.stl
      const res = await fetch(`${base}/raw?path=${encodeURIComponent(name)}`);
      const type = res.headers.get('content-type') || '';
      const back = res.ok ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0);
      assert(
        res.status === 200
          && type === 'application/octet-stream'
          && !/attachment/.test(res.headers.get('content-disposition') || '')
          && res.headers.get('x-content-type-options') === 'nosniff'
          && back.equals(bytes),
        `  ${name} served inline as bytes under nosniff, bytes unchanged`
        + ` (status ${res.status}, type ${type}, ${back.length}/${bytes.length} B)`,
      );
    }

    // The Download button works for the new formats too — the escape hatch when
    // the viewer refuses (an external-reference .gltf, a Draco .glb) or renders
    // something you'd rather open in a real MCAD app.
    const glbDl = await fetch(`${base}/raw?path=cube.glb&download=1`);
    assert(glbDl.status === 200 && /attachment/.test(glbDl.headers.get('content-disposition') || '')
      && Buffer.from(await glbDl.arrayBuffer()).equals(MODEL_FIXTURES['cube.glb']),
      '  cube.glb download forced to attachment, bytes unchanged');

    // The Source button in the viewer drops to the text/hex viewer, which
    // fetches ?view=1. Must work for a model too: it is how an ASCII .obj/.ply/
    // .gltf stays readable now that tapping one opens the 3D viewer instead of
    // the <pre> viewer, and how a binary .glb can at least be inspected as hex.
    const objView = await fetch(`${base}/raw?path=cube.obj&view=1`);
    assert(objView.status === 200
      && (objView.headers.get('content-type') || '') === 'application/octet-stream'
      && Buffer.from(await objView.arrayBuffer()).equals(MODEL_FIXTURES['cube.obj']),
      '  cube.obj view=1 (viewer → Source) serves the bytes for the text viewer');

    // --- KiCad inline (the ECAD viewer fetches the text; byte-for-byte) ---
    // Served as bytes under nosniff: inert data no matter what is inside.
    // Parsing happens in JS inside KiCanvas, never via the HTML/script path.
    const pcbRes = await fetch(`${base}/raw?path=board.kicad_pcb`);
    assert(pcbRes.status === 200, `  raw board.kicad_pcb → 200 (got ${pcbRes.status})`);
    assert(pcbRes.headers.get('content-type') === 'application/octet-stream', `  board.kicad_pcb served inline as bytes (got ${pcbRes.headers.get('content-type')})`);
    assert(!/attachment/.test(pcbRes.headers.get('content-disposition') || ''), `  board.kicad_pcb served inline, not attachment (got ${pcbRes.headers.get('content-disposition')})`);
    assert(pcbRes.headers.get('x-content-type-options') === 'nosniff', '  board.kicad_pcb has nosniff header');
    const pcbBack = Buffer.from(await pcbRes.arrayBuffer());
    assert(pcbBack.equals(KICAD_PCB_BYTES), `  board.kicad_pcb bytes round-trip unchanged (${pcbBack.length} vs ${KICAD_PCB_BYTES.length})`);

    // Sibling fetch: opening a .kicad_sch also pulls sibling schematics so
    // hierarchical sub-sheets resolve. Same endpoint, so this just confirms the
    // second file streams identically.
    const schRes = await fetch(`${base}/raw?path=board.kicad_sch`);
    assert(schRes.status === 200, `  raw board.kicad_sch → 200 (got ${schRes.status})`);
    assert(Buffer.from(await schRes.arrayBuffer()).equals(KICAD_SCH_BYTES), '  board.kicad_sch bytes round-trip unchanged');

    // --- KiCad download fallback (Download button / over-cap path) ---
    const pcbDl = await fetch(`${base}/raw?path=board.kicad_pcb&download=1`);
    assert(pcbDl.status === 200, `  board.kicad_pcb download → 200 (got ${pcbDl.status})`);
    assert((pcbDl.headers.get('content-type') || '') === 'application/octet-stream', `  board.kicad_pcb download served as octet-stream (got ${pcbDl.headers.get('content-type')})`);
    assert(/attachment/.test(pcbDl.headers.get('content-disposition') || ''), `  board.kicad_pcb download forced to attachment (got ${pcbDl.headers.get('content-disposition')})`);
    assert(Buffer.from(await pcbDl.arrayBuffer()).equals(KICAD_PCB_BYTES), '  board.kicad_pcb download bytes round-trip unchanged');

    // --- Inline size cap (text over cap → 413, download still works) ---
    const bigInline = await fetch(`${base}/raw?path=big.txt`);
    assert(bigInline.status === 413, `  big.txt inline → 413 (got ${bigInline.status}; note: relies on default FILEBROWSER_INLINE_MAX=1MiB)`);
    const bigDownload = await fetch(`${base}/raw?path=big.txt&download=1`);
    assert(bigDownload.status === 200, `  big.txt download → 200 (got ${bigDownload.status})`);

    // --- Text/hex viewer (?view=1): any file served inline, capped, nosniff ---
    // The viewer renders bytes itself (textContent / hex), so view=1 hands it the
    // raw bytes of *any* classify() kind inline — never as an attachment, never a
    // guessed mime — while keeping nosniff and the 1 MiB cap.
    const vView = await fetch(`${base}/raw?path=tt_um_i2c.v&view=1`);
    assert(vView.status === 200, `  .v view → 200 (got ${vView.status})`);
    assert((vView.headers.get('content-type') || '') === 'application/octet-stream', `  .v view served as octet-stream (got ${vView.headers.get('content-type')})`);
    assert(!/attachment/.test(vView.headers.get('content-disposition') || ''), '  .v view served inline, not attachment');
    assert(vView.headers.get('x-content-type-options') === 'nosniff', '  .v view has nosniff header');
    assert(Buffer.from(await vView.arrayBuffer()).equals(VERILOG_BYTES), '  .v view bytes round-trip unchanged');

    // A genuine binary previews the same way (the client defaults it to Hex).
    const binView = await fetch(`${base}/raw?path=blob.bin&view=1`);
    assert(binView.status === 200, `  binary view → 200 (got ${binView.status})`);
    assert(Buffer.from(await binView.arrayBuffer()).equals(BIN_BYTES), '  binary view bytes round-trip unchanged');

    // The cap applies to the view path too (over-cap → 413, Download still works).
    const bigView = await fetch(`${base}/raw?path=big.txt&view=1`);
    assert(bigView.status === 413, `  big.txt view → 413 (cap enforced; got ${bigView.status})`);

    // The jail + secret deny-list run before view mode — ?view=1 can't bypass them.
    const envView = await fetch(`${base}/raw?path=${encodeURIComponent('.env')}&view=1`);
    assert(envView.status === 403, `  .env view → 403 (deny-list still applies; got ${envView.status})`);
    // Same sibling-dir target as the traversal block above, for the same reason:
    // it exists on every platform, so the prefix check is what rejects it (#125).
    const travView = await fetch(`${base}/raw?path=${encodeURIComponent(outsideRel)}&view=1`);
    assert(travView.status === 403, `  traversal view → 403 (jail still applies; got ${travView.status})`);

    // --- Validation ---
    const badSession = await fetch(`${URL}/api/files/totally-not-a-session/0`);
    assert(badSession.status === 400, `  bad session → 400 (got ${badSession.status})`);
    const badIndex = await fetch(`${URL}/api/files/${KEY_TEST_SESSION}/abc`);
    assert(badIndex.status === 400, `  bad index → 400 (got ${badIndex.status})`);

    console.log('  • skipped: manual mobile round-trip (lightbox pinch-zoom, save-to-Files) — out of band');
  } catch (err) {
    console.error(`  ✗ file-browser suite errored: ${err.message}`);
    failures += 1;
  } finally {
    if (idx) {
      await tmux('kill-window', '-t', `${KEY_TEST_SESSION}:${idx}`).catch(() => {});
    }
    if (outsideDir) {
      try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch (_) {}
    }
    if (fixtureDir) {
      try { fs.rmSync(fixtureDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

// Verifies the git review endpoints (#45) against a throwaway tmux window rooted
// at a fixture git repo in a known dirty state. The interesting cases are the
// ones a hand-test would never reach: a deleted file (no inode left to
// realpath), a rename (git needs both pathspecs), an untracked file (no index
// entry to diff against), a diff over the byte cap, and the jail/deny cases —
// a `.git` path, traversal, a root outside the allowlist. Fixture + window are
// always torn down.
async function runGitReviewTests() {
  console.log('\ngit review');
  const winName = `e2e-gittest-${process.pid}-${Date.now()}`;
  let idx = null;
  let fixtureDir = null;

  const git = async (dir, ...args) => pExecFile('git', ['-C', dir, ...args]);

  try {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-gittest-'));
    const realFixture = fs.realpathSync(fixtureDir);
    const P = (...p) => path.join(fixtureDir, ...p);

    // --- committed baseline ---
    fs.mkdirSync(P('sub'));
    fs.writeFileSync(P('tracked.txt'), 'one\ntwo\nthree\n');
    fs.writeFileSync(P('gone.txt'), 'delete me\n');
    fs.writeFileSync(P('torename.txt'), 'stable content\nsecond line\n');
    fs.writeFileSync(P('sub', 'spa ced.txt'), 'a\nb\n');
    fs.writeFileSync(P('bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    // A diff bigger than FILEBROWSER_DIFF_MAX (1 MiB default): ~40k lines
    // rewritten is ~2.4 MiB of diff, so the response must come back clipped on a
    // line boundary rather than as an error.
    const bigLines = Array.from({ length: 40000 }, (_, i) => `line ${i} of a very long file`);
    fs.writeFileSync(P('huge.txt'), bigLines.join('\n') + '\n');
    try {
      await git(fixtureDir, 'init', '-q', '-b', 'main');
    } catch (err) {
      console.log(`  • skipping — git unavailable: ${err.message.split('\n')[0]}`);
      return;
    }
    await git(fixtureDir, 'config', 'user.email', 'e2e@example.com');
    await git(fixtureDir, 'config', 'user.name', 'e2e');
    await git(fixtureDir, 'config', 'commit.gpgsign', 'false');
    await git(fixtureDir, 'add', '-A');
    await git(fixtureDir, 'commit', '-qm', 'baseline');

    // --- the dirty state under review ---
    fs.writeFileSync(P('tracked.txt'), 'one\nTWO\nthree\nfour\n');       // 1 add, 1 del, 1 add
    fs.unlinkSync(P('gone.txt'));                                        // deleted
    await git(fixtureDir, 'mv', 'torename.txt', 'renamed.txt');          // pure rename (staged)
    fs.writeFileSync(P('untracked.txt'), 'brand new\nsecond\n');         // untracked
    fs.writeFileSync(P('sub', 'staged.txt'), 'staged add\n');
    await git(fixtureDir, 'add', 'sub/staged.txt');                      // staged addition
    fs.writeFileSync(P('bin.dat'), Buffer.from([0x00, 0xff, 0xfe, 0x09, 0x7f]));
    fs.writeFileSync(P('huge.txt'), bigLines.map((l) => l.toUpperCase()).join('\n') + '\n');
    // Secrets that git WILL report as changed but the deny-list must drop: "the
    // .env changed" is itself a leak, and its diff would be the secret.
    fs.writeFileSync(P('.env'), 'SECRET=should-never-be-served\n');
    fs.writeFileSync(P('server.key'), 'PRIVATE KEY\n');
    // A whole new directory — git collapses it, so it must arrive as one entry.
    fs.mkdirSync(P('newdir'));
    fs.writeFileSync(P('newdir', 'inside.txt'), 'x\n');
    // An untracked symlink out of the jail: the diff endpoint reads untracked
    // files off disk, so this is the path that must be refused.
    try { fs.symlinkSync('/etc/passwd', P('evil-link')); } catch (_) { /* skipped below */ }

    try {
      await newFixtureWindow(KEY_TEST_SESSION, winName, fixtureDir);
    } catch (err) {
      console.log(`  • skipping — could not create throwaway window in ${KEY_TEST_SESSION}: ${err.message.split('\n')[0]}`);
      return;
    }
    const listing = await tmux('list-windows', '-t', KEY_TEST_SESSION, '-F', '#I #W');
    const match = listing.split('\n').find((l) => l.endsWith(' ' + winName));
    if (!match) throw new Error('throwaway window not found in list');
    idx = match.split(' ')[0];
    const statusUrl = `${URL}/api/git/status/${KEY_TEST_SESSION}/${idx}`;
    const diffUrl = `${URL}/api/git/diff/${KEY_TEST_SESSION}/${idx}`;
    const diffOf = (rel, extra) =>
      fetch(`${diffUrl}?path=${encodeURIComponent(rel)}${extra || ''}`);
    console.log(`  • throwaway window ${KEY_TEST_SESSION}:${idx} rooted at ${realFixture}`);
    await new Promise((r) => setTimeout(r, 200));

    // --- status ---
    const stRes = await fetch(statusUrl);
    assert(stRes.status === 200, `  status → 200 (got ${stRes.status})`);
    const st = await stRes.json();
    assert(st.repo === true, `  reports repo:true (got ${st.repo})`);
    assert(st.root === realFixture, `  root is the window cwd (got ${st.root})`);
    assert(st.branch === 'main', `  reports the branch (got ${JSON.stringify(st.branch)})`);
    assert(typeof st.head === 'string' && st.head.length >= 4, `  reports a short HEAD (got ${JSON.stringify(st.head)})`);
    const byPath = Object.fromEntries((st.files || []).map((f) => [f.path, f]));
    assert(byPath['tracked.txt'] && byPath['tracked.txt'].status === 'modified', '  modified file listed as modified');
    assert(byPath['tracked.txt'] && byPath['tracked.txt'].insertions === 2 && byPath['tracked.txt'].deletions === 1,
      `  insertions/deletions counted (got ${JSON.stringify(byPath['tracked.txt'] && [byPath['tracked.txt'].insertions, byPath['tracked.txt'].deletions])})`);
    assert(byPath['gone.txt'] && byPath['gone.txt'].status === 'deleted', '  deleted file listed as deleted');
    assert(byPath['renamed.txt'] && byPath['renamed.txt'].status === 'renamed'
      && byPath['renamed.txt'].oldPath === 'torename.txt',
      `  rename listed with its origin (got ${JSON.stringify(byPath['renamed.txt'] && byPath['renamed.txt'].oldPath)})`);
    assert(byPath['untracked.txt'] && byPath['untracked.txt'].untracked === true, '  untracked file flagged untracked');
    assert(byPath['sub/staged.txt'] && byPath['sub/staged.txt'].staged === true, '  staged addition flagged staged');
    assert(byPath['bin.dat'] && byPath['bin.dat'].binary === true, '  binary file flagged binary');
    assert(byPath['newdir'] && byPath['newdir'].isDir === true, '  a whole new directory arrives as one collapsed entry');
    assert(!byPath['torename.txt'], '  the rename origin is not also listed as its own row');

    // --- deny-list: secrets never appear, even as a name ---
    assert(!byPath['.env'], '  .env is not listed as changed (the name alone would leak)');
    assert(!byPath['server.key'], '  *.key is not listed as changed');
    const envDiff = await diffOf('.env');
    assert(envDiff.status === 403, `  diff .env → 403 (got ${envDiff.status})`);
    const keyDiff = await diffOf('server.key');
    assert(keyDiff.status === 403, `  diff server.key → 403 (got ${keyDiff.status})`);

    // --- .git is not traversable, even though this feature is about git ---
    // The repository database is read by SHELLING OUT to git, never through the
    // file-browser primitives, precisely because `.git` is deny-listed.
    const gitDirDiff = await diffOf('.git/config');
    assert(gitDirDiff.status === 403, `  diff .git/config → 403 (got ${gitDirDiff.status})`);
    const gitHeadDiff = await diffOf('.git/HEAD');
    assert(gitHeadDiff.status === 403, `  diff .git/HEAD → 403 (got ${gitHeadDiff.status})`);
    const gitList = await fetch(`${URL}/api/files/${KEY_TEST_SESSION}/${idx}?path=.git`);
    assert(gitList.status === 403, `  listing .git → 403 (unchanged by this feature; got ${gitList.status})`);

    // --- diff: a modified file ---
    const modRes = await diffOf('tracked.txt');
    assert(modRes.status === 200, `  diff tracked.txt → 200 (got ${modRes.status})`);
    const mod = await modRes.json();
    assert(mod.insertions === 2 && mod.deletions === 1,
      `  diff counts match (got +${mod.insertions} -${mod.deletions})`);
    assert(mod.hunks.length === 1, `  one hunk (got ${mod.hunks.length})`);
    assert(mod.hunks[0].header === '@@ -1,3 +1,4 @@',
      `  hunk header is the expected range (got ${JSON.stringify(mod.hunks[0].header)})`);
    assert(
      JSON.stringify(mod.hunks[0].lines.map((l) => [l.t, l.text]))
      === JSON.stringify([['ctx', 'one'], ['del', 'two'], ['add', 'TWO'], ['ctx', 'three'], ['add', 'four']]),
      `  hunk lines are typed and marker-free (got ${JSON.stringify(mod.hunks[0].lines.map((l) => [l.t, l.text]))})`,
    );
    assert(mod.hunks[0].lines[1].oldNo === 2 && mod.hunks[0].lines[2].newNo === 2,
      '  deleted lines carry oldNo, added lines carry newNo');

    // --- diff: a deleted file (the case realpath jailing cannot serve) ---
    const delRes = await diffOf('gone.txt');
    assert(delRes.status === 200, `  diff a DELETED file → 200 (got ${delRes.status})`);
    const del = await delRes.json();
    assert(del.deletions === 1 && del.hunks.length === 1
      && del.hunks[0].lines.every((l) => l.t === 'del'),
      `  deleted file diffs as all deletions (got ${JSON.stringify(del.hunks[0] && del.hunks[0].lines)})`);

    // --- diff: an untracked file goes through --no-index ---
    const newRes = await diffOf('untracked.txt', '&untracked=1');
    assert(newRes.status === 200, `  diff an UNTRACKED file → 200 (got ${newRes.status})`);
    const fresh = await newRes.json();
    assert(fresh.insertions === 2 && fresh.deletions === 0,
      `  untracked file diffs as all additions (got +${fresh.insertions} -${fresh.deletions})`);
    assert(
      JSON.stringify(fresh.hunks[0].lines.map((l) => l.text)) === JSON.stringify(['brand new', 'second']),
      `  untracked content round-trips (got ${JSON.stringify(fresh.hunks[0].lines.map((l) => l.text))})`,
    );

    // --- diff: a rename needs both pathspecs to pair ---
    const renRes = await diffOf('renamed.txt', '&old=' + encodeURIComponent('torename.txt'));
    assert(renRes.status === 200, `  diff a rename → 200 (got ${renRes.status})`);
    const ren = await renRes.json();
    assert(ren.insertions === 0 && ren.deletions === 0 && ren.hunks.length === 0,
      `  a pure rename shows no line changes (got +${ren.insertions} -${ren.deletions}, ${ren.hunks.length} hunks)`);
    assert(
      (ren.files || []).some((f) => f.oldPath === 'torename.txt' && f.newPath === 'renamed.txt'),
      `  the rename is reported as one old→new pair (got ${JSON.stringify(ren.files)})`,
    );
    // Without ?old, git has only the new name and reports a whole-file addition.
    const renNoOld = await (await diffOf('renamed.txt')).json();
    assert(renNoOld.insertions > 0,
      `  without ?old the same file reads as an addition (got +${renNoOld.insertions}) — which is why ?old exists`);

    // --- diff: a file with a space in its name (pathspec quoting) ---
    fs.appendFileSync(P('sub', 'spa ced.txt'), 'c\n');
    const spacedRes = await diffOf('sub/spa ced.txt');
    assert(spacedRes.status === 200, `  diff "sub/spa ced.txt" → 200 (got ${spacedRes.status})`);
    const spaced = await spacedRes.json();
    assert(spaced.insertions === 1, `  a path with a space still matches exactly one file (got +${spaced.insertions})`);

    // --- diff: binary ---
    const binRes = await diffOf('bin.dat');
    assert(binRes.status === 200, `  diff a binary file → 200 (got ${binRes.status})`);
    const bin = await binRes.json();
    assert(bin.binary === true && bin.hunks.length === 0,
      `  binary diff is flagged, with no hunks (got binary=${bin.binary}, ${bin.hunks.length} hunks)`);

    // --- diff: over the byte cap is truncated, not an error ---
    const hugeRes = await diffOf('huge.txt');
    assert(hugeRes.status === 200, `  an oversized diff → 200, not 413 (got ${hugeRes.status})`);
    const huge = await hugeRes.json();
    assert(huge.truncated === true, `  oversized diff is flagged truncated (got ${huge.truncated})`);
    // A full rewrite emits every deletion before the first insertion, so the
    // surviving prefix of a clipped diff can legitimately be all deletions.
    assert(huge.hunks.length > 0 && (huge.insertions + huge.deletions) > 0,
      `  oversized diff still returns the leading hunks (got ${huge.hunks.length} hunks, +${huge.insertions} -${huge.deletions})`);
    const lastHunk = huge.hunks[huge.hunks.length - 1];
    const lastLine = lastHunk.lines[lastHunk.lines.length - 1];
    assert(
      /^(line|LINE) \d+ of a very long file$/.test(lastLine.text),
      `  truncation lands on a line boundary, never mid-line (got ${JSON.stringify(lastLine.text)})`,
    );

    // --- pathspec magic cannot widen the jail ---
    // `:(top)…` would re-root a pathspec at the repository top, escaping a root
    // that is a subdirectory; `*` would glob. Both are neutralised by :(literal),
    // so they match nothing rather than something they shouldn't.
    const magic = await diffOf(':(top)tracked.txt');
    assert(magic.status === 200 && (await magic.json()).hunks.length === 0,
      '  a :(top) pathspec matches nothing (magic is neutralised, not honoured)');
    const glob = await diffOf('*.txt');
    assert(glob.status === 200 && (await glob.json()).hunks.length === 0,
      '  a glob pathspec matches nothing');

    // --- jail: traversal + absolute paths ---
    const travDiff = await diffOf('../../../../etc/passwd');
    assert(travDiff.status === 403, `  diff ../../etc/passwd → 403 (got ${travDiff.status})`);
    const absDiff = await diffOf('/etc/passwd');
    assert(absDiff.status === 400, `  diff /etc/passwd (absolute) → 400 (got ${absDiff.status})`);
    const noPath = await fetch(diffUrl);
    assert(noPath.status === 400, `  diff with no ?path → 400 (got ${noPath.status})`);
    const travOld = await diffOf('tracked.txt', '&old=' + encodeURIComponent('../../../etc/passwd'));
    assert(travOld.status === 403, `  ?old is jailed the same way → 403 (got ${travOld.status})`);

    // --- jail: an untracked symlink out of the tree is refused ---
    // This is the one path where the diff endpoint touches the filesystem, so it
    // gets the full realpath jail rather than the lexical one.
    if (fs.existsSync(P('evil-link'))) {
      const symDiff = await diffOf('evil-link', '&untracked=1');
      assert(symDiff.status === 403,
        `  diff an untracked symlink to /etc/passwd → 403 (got ${symDiff.status})`);
    } else {
      console.log('  • skipped: untracked symlink escape (could not create symlink)');
    }

    // --- root allowlist ---
    const badRootStatus = await fetch(`${statusUrl}?root=${encodeURIComponent('/etc')}`);
    assert(badRootStatus.status === 403, `  status with a root outside the allowlist → 403 (got ${badRootStatus.status})`);
    const badRootDiff = await fetch(`${diffUrl}?path=tracked.txt&root=${encodeURIComponent('/etc')}`);
    assert(badRootDiff.status === 403, `  diff with a root outside the allowlist → 403 (got ${badRootDiff.status})`);

    // --- validation ---
    const badSession = await fetch(`${URL}/api/git/status/totally-not-a-session/0`);
    assert(badSession.status === 400, `  bad session → 400 (got ${badSession.status})`);
    const badIndex = await fetch(`${URL}/api/git/status/${KEY_TEST_SESSION}/abc`);
    assert(badIndex.status === 400, `  bad index → 400 (got ${badIndex.status})`);
    const badSessionDiff = await fetch(`${URL}/api/git/diff/totally-not-a-session/0?path=x`);
    assert(badSessionDiff.status === 400, `  bad session on diff → 400 (got ${badSessionDiff.status})`);

    // --- read-only: nothing above may have touched the repo ---
    // Rename detection collapses the pair, so the staged set is the new name
    // plus the staged addition — exactly what the fixture put there, and nothing
    // the endpoints could have added.
    const { stdout: staged } = await pExecFile('git', ['-C', fixtureDir, 'diff', '--cached', '--name-only']);
    assert(
      staged.trim().split('\n').sort().join(',') === 'renamed.txt,sub/staged.txt',
      `  the index is exactly as the fixture left it (got ${JSON.stringify(staged.trim().split('\n'))})`,
    );
    assert(fs.readFileSync(P('untracked.txt'), 'utf8') === 'brand new\nsecond\n',
      '  the working tree is untouched');

    console.log('  • skipped: manual mobile review pass (read a real branch on a phone) — out of band');
  } catch (err) {
    console.error(`  ✗ git review suite errored: ${err.message}`);
    failures += 1;
  } finally {
    if (idx) {
      await tmux('kill-window', '-t', `${KEY_TEST_SESSION}:${idx}`).catch(() => {});
    }
    if (fixtureDir) {
      try { fs.rmSync(fixtureDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

// A step that never ends must not hold the machine: the last line printed says
// where it stopped. (A run takes about a minute and a half.)
const LIMIT_MIN = Number(process.env.E2E_LIMIT_MIN) || 10;
setTimeout(() => { console.error(`\nStill not done after ${LIMIT_MIN} minutes: stopped.`); process.exit(1); }, LIMIT_MIN * 60000).unref();

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
