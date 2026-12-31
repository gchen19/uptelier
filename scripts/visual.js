#!/usr/bin/env node
// Theme-matrix visual regression for uptelier's app chrome.
//
// Captures deterministic, terminal-free chrome views across all 6 themes and
// pixel-compares them against committed baselines. This is the "test the colour
// scheme / UX" tool the native-terminal cutover unblocked. It deliberately does
// NOT touch the xterm canvas — WebGL comes back blank in headless/swiftshader
// capture, so terminal *content* is asserted via the e2e buffer reads, never
// pixels. Here we shoot only the HTML/CSS chrome the themes actually skin.
//
// Views per theme (all static given fixed windows, so they diff cleanly):
//   - list-view        : header + session cards (accents, badges, surfaces)
//   - appearance-drawer : the theme picker itself — the densest colour sample
//   - new-session-modal : modal chrome over a dimmed backdrop
//
// Usage:
//   URL=http://localhost:PORT node scripts/visual.js            # compare vs baseline
//   URL=... node scripts/visual.js --update                     # (re)generate baselines
//   TARGET=emulator CDP_URL=http://localhost:9222 \
//     node scripts/visual.js                                    # on-device lane (real Blink)
//
// Baselines: tests/visual/baseline/<view>.<theme>.png (committed). On a mismatch
// the diff image is written to tests/visual/diff/ (gitignored). Baselines are
// renderer-specific: CI compares in Playwright's Docker image, and
// scripts/visual-docker.sh makes them in the same one.

const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');
const pixelmatch = require('pixelmatch').default || require('pixelmatch');
const { acquireBrowser, TARGET } = require('./lib/harness');

const URL = process.env.URL || 'http://localhost:7682';
const UPDATE = process.argv.includes('--update');
// Allow >0 because antialiasing on text can flip a handful of subpixels even on
// the same renderer. 0.1% of the viewport is far below any real visual change.
const MAX_RATIO = Number(process.env.VISUAL_MAX_RATIO || 0.001);

const THEMES = ['midnight', 'amoled', 'monokai', 'nord', 'solarized', 'paper'];

// Committed baselines live under a tracked path (NOT screenshots/, which is
// gitignored wholesale); transient diff images sit alongside, gitignored.
const OUT = path.join(__dirname, '..', 'tests', 'visual');
const BASE_DIR = path.join(OUT, 'baseline');
const DIFF_DIR = path.join(OUT, 'diff');

let failures = 0;
let compared = 0;

// Injected before every page load to keep captures deterministic:
//  - freeze transitions/animations and hide the caret (no mid-blink diffs);
//  - neutralise the session card's STATEFUL indicators. isRunning is
//    time-dependent (lib/terminal-backend.js: active within RUNNING_THRESHOLD_MS of the last
//    activity), so the running spinner/pulse — and the bell — flip based on
//    wall-clock timing during the capture loop. Force the idle card look and hide
//    the spinner/dot so list-view snapshots are stable. These dynamic indicators
//    are excluded from regression on purpose, the same way the WebGL terminal is.
function freezeMotion() {
  window.addEventListener('DOMContentLoaded', () => {
    const s = document.createElement('style');
    s.textContent =
      '*,*::before,*::after{transition:none!important;animation:none!important;' +
      'caret-color:transparent!important;scroll-behavior:auto!important}' +
      '.run-spinner,.bell-dot{display:none!important}' +
      '.window-card.is-running,.window-card.has-bell{' +
      'border-left:1px solid var(--border)!important;background:var(--surface)!important}';
    document.head.appendChild(s);
  });
}

function compare(name, actualBuf) {
  compared += 1;
  const basePath = path.join(BASE_DIR, name + '.png');

  if (UPDATE || !fs.existsSync(basePath)) {
    fs.mkdirSync(BASE_DIR, { recursive: true });
    fs.writeFileSync(basePath, actualBuf);
    console.log(`  ~ ${UPDATE ? 'updated' : 'created'} baseline ${name}`);
    return;
  }

  const actual = PNG.sync.read(actualBuf);
  const base = PNG.sync.read(fs.readFileSync(basePath));

  if (actual.width !== base.width || actual.height !== base.height) {
    fs.mkdirSync(DIFF_DIR, { recursive: true });
    fs.writeFileSync(path.join(DIFF_DIR, name + '.actual.png'), actualBuf);
    console.error(
      `  ✗ ${name} — size ${actual.width}x${actual.height} vs baseline ${base.width}x${base.height}`,
    );
    failures += 1;
    return;
  }

  const { width, height } = base;
  const diff = new PNG({ width, height });
  const n = pixelmatch(base.data, actual.data, diff.data, width, height, { threshold: 0.1 });
  const ratio = n / (width * height);

  if (ratio > MAX_RATIO) {
    fs.mkdirSync(DIFF_DIR, { recursive: true });
    fs.writeFileSync(path.join(DIFF_DIR, name + '.png'), PNG.sync.write(diff));
    fs.writeFileSync(path.join(DIFF_DIR, name + '.actual.png'), actualBuf); // becomes the baseline if the change is wanted
    console.error(
      `  ✗ ${name} — ${n} px differ (${(ratio * 100).toFixed(3)}% > ${(MAX_RATIO * 100).toFixed(2)}%) → tests/visual/diff/${name}.png`,
    );
    failures += 1;
    return;
  }
  console.log(`  ✓ ${name} — ${n} px differ (${(ratio * 100).toFixed(3)}%)`);
}

async function waitListLoaded(page) {
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#window-list');
      return el && !el.textContent.includes('Loading');
    },
    { timeout: 8000 },
  );
}

async function setTheme(page, themeId) {
  await page.evaluate((id) => localStorage.setItem('uptelier:theme', id), themeId);
  await page.reload({ waitUntil: 'load' });
  await waitListLoaded(page);
  // Let the pre-paint theme apply and the list settle.
  await page.waitForTimeout(150);
}

// What a view shows can come from the server after it opened: wait until no
// request is under way, and none follows. (A fixed 150 ms was too short for
// the New terminal sheet on a busy runner.)
const asking = new Set();
async function settled(page) {
  const end = Date.now() + 10000;
  for (let quiet = 0; quiet < 4 && Date.now() < end;) {
    await page.waitForTimeout(50);
    quiet = asking.size ? 0 : quiet + 1;
  }
  if (asking.size) console.error(`  still waiting for ${[...asking].map((r) => r.url()).join(', ')}`);
}

async function shoot(page) {
  await settled(page);
  return page.screenshot({ fullPage: false });
}

async function captureTheme(page, theme) {
  await setTheme(page, theme);

  // 1. list-view (close any leftover overlay first). Overlays are closed through
  // the app's own close paths: since #55 an open dialog marks the background
  // `inert`, so yanking `.open` off by hand would strand the page unclickable.
  await page.evaluate(() => {
    if (typeof closeAppearanceDrawer === 'function') closeAppearanceDrawer();
    if (typeof closeNewSessionModal === 'function') closeNewSessionModal();
    document.querySelectorAll('.settings-drawer.open, .new-session-modal.open')
      .forEach((el) => el.classList.remove('open'));
  });
  await page.waitForTimeout(80);
  compare(`list-view.${theme}`, await shoot(page));

  // 2. appearance drawer — the theme picker.
  await page.evaluate(() => {
    if (typeof openAppearanceDrawer === 'function') openAppearanceDrawer();
    else document.getElementById('appearance-drawer').classList.add('open');
  });
  await page.waitForTimeout(150);
  compare(`appearance-drawer.${theme}`, await shoot(page));
  await page.evaluate(() => {
    if (typeof closeAppearanceDrawer === 'function') closeAppearanceDrawer();
    else document.getElementById('appearance-drawer').classList.remove('open');
  });
  await page.waitForTimeout(80);

  // 3. new-session modal.
  await page.evaluate(() => {
    const btn = document.querySelector('button.btn-header[title="New terminal"]');
    if (btn) btn.click();
    else document.getElementById('new-session-modal').classList.add('open');
  });
  await page.waitForTimeout(150);
  compare(`new-session-modal.${theme}`, await shoot(page));
  await page.evaluate(() => {
    if (typeof closeNewSessionModal === 'function') closeNewSessionModal();
    else document.getElementById('new-session-modal').classList.remove('open');
  });
  await page.waitForTimeout(80);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const { page, close } = await acquireBrowser({ initScript: freezeMotion });

  page.on('request', (r) => { if (/^\/api\/(?!reload-events)/.test(new globalThis.URL(r.url()).pathname)) asking.add(r); }); // that one never ends
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) asking.clear(); }); // the old page's don't always end
  for (const e of ['requestfinished', 'requestfailed']) page.on(e, (r) => asking.delete(r));
  page.on('pageerror', (err) => console.error('[pageerror]', err.message));

  // A terminal counts as running for a few seconds after its last output, which
  // the card also says in words: "Running" or "Idle", depending on the moment.
  await page.route('**/api/windows', async (r) => {
    const res = await r.fetch();
    const list = await res.json();
    await r.fulfill({ response: res, json: Array.isArray(list) ? list.map((w) => ({ ...w, isRunning: false, hasBell: false })) : list });
  });

  // The page shows the computer's name: not one that is somebody's, in pictures
  // that everybody can see.
  await page.route('**/api/hostname', async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { ...(await res.json()), hostname: 'workshop' } });
  });
  // Different for every commit and machine: without it Settings leaves it out.
  await page.route('**/api/version', (r) => r.fulfill({ status: 404, body: '' }));
  // A speech model installed on this computer would put a microphone in the pictures.
  await page.route('**/api/speech/ready', (r) => r.fulfill({ json: { ready: false } }));

  console.log(`→ ${URL}  (TARGET=${TARGET}${UPDATE ? ', --update' : ''})`);
  await page.goto(URL, { waitUntil: 'load' });
  await waitListLoaded(page);

  for (const theme of THEMES) {
    console.log(`\ntheme: ${theme}`);
    try {
      await captureTheme(page, theme);
    } catch (err) {
      console.error(`  ✗ ${theme} errored: ${err.message}`);
      failures += 1;
    }
  }

  await close();

  console.log(
    `\n${compared} view(s) across ${THEMES.length} themes — ${failures} mismatch(es).`,
  );
  if (UPDATE) {
    console.log('Baselines written. Review them, then commit tests/visual/baseline/.');
    return;
  }
  if (failures) process.exit(1);
  console.log('All theme views match baseline.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
