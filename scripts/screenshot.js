#!/usr/bin/env node
// Capture mobile-emulated screenshots of hearthbay for visual review.
//
// Usage:
//   node scripts/screenshot.js                 # http://localhost:7682, iPhone 14 Pro
//   URL=http://host:7682 node scripts/screenshot.js
//   DEVICE="Pixel 7" node scripts/screenshot.js
//
// Output: screenshots/<name>.png (overwritten each run).

const { chromium, devices } = require('playwright');
const { waitForNativeTerminal } = require('./lib/harness');
const fs = require('fs');
const path = require('path');

const URL = process.env.URL || 'http://localhost:7682';
const DEVICE = process.env.DEVICE || 'iPhone 14 Pro';
const OUT_DIR = path.join(__dirname, '..', 'screenshots');

async function main() {
  if (!devices[DEVICE]) {
    console.error(`Unknown device "${DEVICE}". Examples: "iPhone 14 Pro", "Pixel 7", "iPad (gen 7)".`);
    process.exit(1);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const browser = await chromium.launch();
  const context = await browser.newContext({ ...devices[DEVICE] });
  // Disable the iframe→parent kb message handler in the parent. Otherwise
  // the iframe's own visualViewport (which reports open:false in headless)
  // would overwrite any keybar state we set up for screenshots.
  // Also seed a couple of custom macros so the macros screenshot shows
  // both defaults and the green-tinted custom ones.
  await context.addInitScript(() => {
    window.__kbHandlerDisabled = true;
    localStorage.setItem('hearthbay:macros', JSON.stringify([
      { label: '/whoami', text: '/whoami' },
      { label: 'help', text: 'help me understand ' },
    ]));
  });
  const page = await context.newPage();

  page.on('pageerror', (err) => console.error('[pageerror]', err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.error('[console.error]', msg.text());
  });

  console.log(`→ ${URL}  (${DEVICE})`);
  // 'load' (not 'networkidle') because SSE live-reload keeps a long-lived
  // connection open — the page would never reach networkidle.
  await page.goto(URL, { waitUntil: 'load' });

  // List view: wait until the loading placeholder is gone.
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#window-list');
      return el && !el.textContent.includes('Loading');
    },
    { timeout: 5000 },
  ).catch(() => console.warn('list-view did not finish loading within 5s'));

  await shoot(page, 'list-view');

  // Swipe-to-delete preview on the first card, if any.
  const firstCard = page.locator('.swipe-container').first();
  if (await firstCard.count()) {
    const box = await firstCard.boundingBox();
    if (box) {
      const y = box.y + box.height / 2;
      await page.touchscreen.tap(box.x + box.width - 20, y); // ensure focus
      // Simulated swipe-left
      await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        const container = el && el.closest('.swipe-container');
        if (!container) return;
        const card = container.querySelector('.window-card');
        card.style.transition = 'none';
        card.style.transform = 'translateX(-80px)';
        container.classList.add('swiped');
      }, { x: box.x + box.width / 2, y });
      await page.waitForTimeout(150);
      await shoot(page, 'list-view-swiped');
    }

    // Open the first session → session view with terminal iframe.
    await page.evaluate(() => {
      document.querySelectorAll('.window-card').forEach((c) => {
        c.style.transition = 'none';
        c.style.transform = '';
      });
      document.querySelectorAll('.swipe-container').forEach((c) => c.classList.remove('swiped'));
    });
    await firstCard.locator('.window-card').click();
    await page.waitForSelector('#session-view.active', { timeout: 5000 }).catch(() => {});
    // Wait for the terminal to render before shooting. Native: the xterm mount
    // + open PTY socket; ttyd: a fixed beat for the iframe to load.
    const backend = await page.evaluate(() =>
      typeof termBackend !== 'undefined' ? termBackend : 'ttyd',
    );
    if (backend === 'native') {
      await waitForNativeTerminal(page, { timeout: 8000 }).catch(() =>
        console.warn('native terminal did not come up within 8s'),
      );
    } else {
      await page.waitForTimeout(1500);
    }

    // State 1: collapsed FAB (default).
    await page.evaluate(() => {
      const kb = document.getElementById('keybar');
      kb.classList.remove('expanded', 'kb-open');
    });
    await shoot(page, 'session-view-keybar-collapsed');

    // State 2: user-expanded standalone bar (no soft keyboard).
    await page.evaluate(() => {
      const kb = document.getElementById('keybar');
      kb.classList.add('expanded');
      kb.classList.remove('kb-open');
    });
    await page.waitForTimeout(200);
    await shoot(page, 'session-view-keybar-expanded');

    // State 3: simulated soft-keyboard open — bar attached to keyboard top.
    // We can't trigger a real OS keyboard in headless chromium, so fake the
    // visualViewport offset by setting --kb-bottom directly and adding kb-open.
    await page.evaluate(() => {
      const kb = document.getElementById('keybar');
      kb.classList.add('expanded', 'kb-open');
      // Pretend the keyboard takes ~340px of the viewport (typical iPhone).
      kb.style.setProperty('--kb-bottom', '340px');
    });
    await page.waitForTimeout(200);
    await shoot(page, 'session-view-keybar-kb-open');

    // Phase 2: modifier states (armed / locked).
    await page.evaluate(() => {
      const kb = document.getElementById('keybar');
      kb.classList.add('expanded');
      kb.classList.remove('kb-open');
      kb.style.removeProperty('--kb-bottom');
      // Shift armed (one-shot)
      const shift = document.querySelector('[data-mod="shift"]');
      if (shift) shift.dataset.state = 'armed';
      // Scroll the row so modifiers are visible.
      const row = document.querySelector('.keybar-row');
      if (row) row.scrollLeft = row.scrollWidth;
    });
    await page.waitForTimeout(200);
    await shoot(page, 'session-view-keybar-shift-armed');

    await page.evaluate(() => {
      const ctrl = document.querySelector('[data-mod="ctrl"]');
      if (ctrl) ctrl.dataset.state = 'locked';
      const shift = document.querySelector('[data-mod="shift"]');
      if (shift) shift.dataset.state = 'idle';
    });
    await page.waitForTimeout(200);
    await shoot(page, 'session-view-keybar-ctrl-locked');

    // Phase 3: edit palette expanded (row 3 visible).
    await page.evaluate(() => {
      const kb = document.getElementById('keybar');
      kb.classList.add('show-edit');
      const ctrl = document.querySelector('[data-mod="ctrl"]');
      if (ctrl) ctrl.dataset.state = 'idle';
      const toggle = document.querySelector('[data-toggle="edit"]');
      if (toggle) toggle.dataset.state = 'locked';
    });
    await page.waitForTimeout(200);
    await shoot(page, 'session-view-keybar-edit-open');

    // Phase 4 backlog: macros palette expanded (row 4 visible).
    await page.evaluate(() => {
      const kb = document.getElementById('keybar');
      kb.classList.add('expanded', 'show-macros');
      kb.classList.remove('show-edit', 'kb-open');
      const editToggle = document.querySelector('[data-toggle="edit"]');
      if (editToggle) editToggle.dataset.state = 'idle';
      const macroToggle = document.querySelector('[data-toggle="macros"]');
      if (macroToggle) macroToggle.dataset.state = 'locked';
    });
    await page.waitForTimeout(200);
    await shoot(page, 'session-view-keybar-macros-open');

    // Phase 4 backlog: settings drawer opened (long-press × in real use).
    await page.evaluate(() => {
      if (typeof window.openSettingsDrawer === 'function') window.openSettingsDrawer();
      else document.getElementById('settings-drawer').classList.add('open');
    });
    await page.waitForTimeout(250);
    await shoot(page, 'session-view-settings-drawer');
    // Close drawer before continuing (defensive).
    await page.evaluate(() => {
      if (typeof window.closeSettingsDrawer === 'function') window.closeSettingsDrawer();
      else document.getElementById('settings-drawer').classList.remove('open');
    });
  } else {
    console.log('No active sessions — skipping session-view capture.');
  }

  await browser.close();
  console.log(`✓ screenshots written to ${path.relative(process.cwd(), OUT_DIR)}/`);
}

async function shoot(page, name) {
  const file = path.join(OUT_DIR, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  console.log(`  • ${path.relative(process.cwd(), file)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
