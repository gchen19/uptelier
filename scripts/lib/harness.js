// Shared Playwright harness for hearthbay's frontend tests and screenshots.
//
// Two jobs, both born from the native-terminal cutover (epic #49):
//
//  1. Browser acquisition behind a TARGET driver, so the *same* test body runs
//     either headless in CI (fast, deterministic) or against the real Android
//     emulator over CDP (real Blink, real soft keyboard, real touch). The
//     emulator is the only faithful way to exercise the soft-keyboard / keybar
//     / visualViewport UX — Playwright device emulation never raises a real
//     keyboard. See next-session.md "Android emulator".
//
//  2. The native-terminal helpers that replaced the old ttyd-iframe assertions.
//     With xterm.js first-party, `nativeTerm` is a page global we can read
//     directly — the cross-document iframe that used to wall off the terminal
//     is gone. NOTE: the WebGL canvas does NOT capture in headless/swiftshader
//     screenshots, so terminal *content* is asserted via the xterm buffer
//     (readTerminalBuffer), never via pixels. App chrome screenshots fine.
//
// Env:
//   TARGET   headless (default) | emulator
//   DEVICE   Playwright device profile for headless (default "iPhone 14 Pro")
//   CDP_URL  emulator Chrome DevTools endpoint (default http://localhost:9222)

const { chromium, devices } = require('playwright');

const TARGET = process.env.TARGET || 'headless';
const DEVICE = process.env.DEVICE || 'iPhone 14 Pro';
const CDP_URL = process.env.CDP_URL || 'http://localhost:9222';

// Acquire { browser, context, page, target, close } for the configured target.
//
// headless: launch chromium with a device profile. Deterministic; this is the
//   CI lane. `initScript` is injected via context.addInitScript before any nav.
//
// emulator: attach to the Android emulator's already-running Chrome over CDP.
//   `adb forward tcp:9222 localabstract:chrome_devtools_remote` must already be
//   up (see next-session.md). Real Blink + real keyboard + real touch; this is
//   the on-device acceptance lane. We reuse the foreground tab so a caller can
//   drive the page Playwright navigated to.
async function acquireBrowser({ initScript } = {}) {
  if (TARGET === 'emulator') {
    const browser = await chromium.connectOverCDP(CDP_URL);
    const context = browser.contexts()[0] || (await browser.newContext());
    if (initScript) await context.addInitScript(initScript);
    const page = context.pages()[0] || (await context.newPage());
    return { browser, context, page, target: TARGET, close: () => browser.close() };
  }
  const browser = await chromium.launch();
  const context = await browser.newContext({ ...devices[DEVICE] });
  if (initScript) await context.addInitScript(initScript);
  const page = await context.newPage();
  return { browser, context, page, target: TARGET, close: () => browser.close() };
}

// Wait until the first-party xterm terminal is mounted and its PTY WebSocket is
// open. Replaces the legacy "iframe src points at /term/PORT + wait 1500ms for
// ttyd" heuristic. `nativeTerm` is a top-level lexical global in index.html's
// classic script — reachable by bare name inside page context, but NOT a
// property of window — so we reference it bare and guard with typeof.
async function waitForNativeTerminal(page, { timeout = 10000 } = {}) {
  await page.waitForSelector('#terminal-native .xterm', { timeout });
  await page.waitForFunction(
    () =>
      typeof nativeTerm !== 'undefined' &&
      nativeTerm.term &&
      nativeTerm.ws &&
      nativeTerm.ws.readyState === 1, // WebSocket.OPEN
    { timeout },
  );
  // The loading overlay is cleared in ws.onopen; confirm so screenshots/tests
  // don't catch the spinner mid-connect.
  await page.waitForFunction(
    () => {
      const el = document.getElementById('terminal-loading');
      return !el || el.hidden;
    },
    { timeout },
  );
}

// Serialize terminal text from the xterm buffer. `rows` > 0 returns the last
// N rows of the whole scrollback (history-inclusive); rows === 0 returns just
// the visible viewport. This is the WebGL-canvas-blind path: it reads the cell
// model, so it works identically headless, on swiftshader, and on the emulator
// where a pixel screenshot of the GL canvas comes back blank.
async function readTerminalBuffer(page, { rows = 0 } = {}) {
  return page.evaluate((n) => {
    const t = typeof nativeTerm !== 'undefined' && nativeTerm.term;
    if (!t) return null;
    const buf = t.buffer.active;
    const start = n > 0 ? Math.max(0, buf.length - n) : buf.viewportY;
    const end = n > 0 ? buf.length : buf.viewportY + t.rows;
    const lines = [];
    for (let i = start; i < end; i++) {
      const line = buf.getLine(i);
      lines.push(line ? line.translateToString(true) : '');
    }
    return lines.join('\n').replace(/\s+$/, '');
  }, rows);
}

module.exports = {
  TARGET,
  DEVICE,
  CDP_URL,
  acquireBrowser,
  waitForNativeTerminal,
  readTerminalBuffer,
};
