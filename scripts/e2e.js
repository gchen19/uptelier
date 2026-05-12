#!/usr/bin/env node
// Smoke test for claude-dash. Verifies: list renders, hostname is loaded,
// swipe-to-delete reveals the Kill button, session view opens with a
// terminal iframe whose src points at the proxied ttyd endpoint.
//
// Usage: URL=http://localhost:7682 node scripts/e2e.js
// Exits 0 on success, 1 on any failed assertion.

const { chromium, devices } = require('playwright');
const { execFile } = require('child_process');
const { promisify } = require('util');
const pExecFile = promisify(execFile);

const URL = process.env.URL || 'http://localhost:7682';
const DEVICE = process.env.DEVICE || 'iPhone 14 Pro';
const KEY_TEST_SESSION = process.env.KEY_TEST_SESSION || 'claude-hub';

async function tmux(...args) {
  const { stdout } = await pExecFile('tmux', args);
  return stdout.trim();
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

  const cardCount = await page.locator('.swipe-container').count();
  console.log(`  • ${cardCount} session card(s) visible`);

  if (cardCount === 0) {
    const empty = await page.locator('.empty-state').textContent();
    assert(/No active|Could not/.test(empty || ''), 'empty state rendered');
    console.log('\nNo active sessions — skipping swipe/iframe assertions.');
    await browser.close();
    if (failures) process.exit(1);
    console.log('\nAll assertions passed.');
    return;
  }

  // --- swipe-to-delete ---
  console.log('\nswipe-to-delete');
  const first = page.locator('.swipe-container').first();
  const killBtn = first.locator('.btn-kill');
  await first.evaluate((container) => {
    const card = container.querySelector('.window-card');
    card.style.transition = 'none';
    card.style.transform = 'translateX(-80px)';
    container.classList.add('swiped');
  });
  await page.waitForTimeout(100);
  assert(await killBtn.isVisible(), 'Kill button revealed after swipe');

  // Reset swipe so the click below opens the session instead of triggering kill.
  await first.evaluate((container) => {
    const card = container.querySelector('.window-card');
    card.style.transform = '';
    container.classList.remove('swiped');
  });

  // --- session view ---
  console.log('\nsession-view');
  await first.locator('.window-card').click();
  await page.waitForSelector('#session-view.active', { timeout: 5000 });
  assert(true, 'session-view became active');

  const frameSrc = await page.locator('#terminal-frame').getAttribute('src');
  assert(/^\/term\/\d+\//.test(frameSrc || ''), `iframe src points at proxy (got "${frameSrc}")`);

  // Give ttyd a chance to load inside the iframe.
  await page.waitForTimeout(1500);
  const xtermPresent = await page.frameLocator('#terminal-frame').locator('.xterm, body').count();
  assert(xtermPresent > 0, 'iframe document loaded');

  await browser.close();

  // --- key endpoints (throwaway tmux window) ---
  await runKeyEndpointTests();

  if (failures) {
    console.error(`\n${failures} assertion(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll assertions passed.');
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
    await tmux('new-window', '-t', KEY_TEST_SESSION, '-n', winName, '-d');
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

    // Round-trip: type something, fire Ctrl+C via the API, verify ^C in pane.
    await tmux('send-keys', '-t', target, 'echo wired-up-correctly');
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${URL}/api/action/${KEY_TEST_SESSION}/${idx}/key-ctrl-c`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 300));
    const captured = await tmux('capture-pane', '-t', target, '-p', '-S', '-20');
    assert(
      captured.includes('^C'),
      `Ctrl+C round-trip leaves ^C in pane (last line: "${captured.trim().split('\n').pop()}")`,
    );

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
      body: JSON.stringify({ seq: 'C-u' }), // clear any residual input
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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
