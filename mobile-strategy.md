# Mobile-First Strategy & Architecture Review

**Status:** decided and mostly built. Option (c) is live and the default since July 2026; what is left is deleting the ttyd path (§6, Phase 3). This document superseded the tactical patching in [`soft-keyboard-debug.md`](soft-keyboard-debug.md) by reframing the problem as architectural.
**Area:** the whole mobile experience — soft keyboard, touch scroll, UI responsiveness, and the terminal-delivery architecture that underlies all three
**Audience:** maintainers deciding whether to keep patching the current ttyd-in-an-iframe design or revise it
**Date:** 2026-06-29

## What was built

How it works for you: [On the phone](docs/phone.md) and [Terminals and devices](docs/terminals.md).

| Phase (§6) | Status |
|---|---|
| 0–2, bridge and first-party terminal | done, June 2026 (#58) |
| 3, native as the default | done, July 2026 (#74) |
| 3, delete the ttyd path | **not done.** The iframe, the script injection, the keyboard signals and the synthetic scroll are still there, for `UPTELIER_TERM=ttyd` only |
| 4, regression fence | done: `runKeyboardFenceTests` in `scripts/e2e.js`, for a tab and for the installed app |

- **The terminal is part of the page:** xterm.js from `public/vendor/xterm/`, a WebSocket at `/ws/term/:session/:index`, and one PTY per connection (`lib/native-term.js`).
- **tmux is one engine of several now.** `UPTELIER_ENGINE` picks it (`lib/terminal-backend.js`); see [terminals.md](docs/terminals.md).
- **Different from §4:** the keybar is placed with `bottom`, not a transform; the VirtualKeyboard API isn't used; without WebGL, xterm.js draws with its own DOM renderer, not a canvas addon.
- **Not built:** patches to xterm.js, a grid of several terminals, a compact/expanded switch.
- **Added since:** on a touch device a terminal opens in the [messages view](docs/phone.md#the-messages-view); the terminal described here is behind it.

The rest is the original text. "Today" and "current" in it mean June 2026.

---

## 0. TL;DR — the verdict

> **The mobile pain (keyboard collapse, failed scroll gestures, jank) is mostly *architectural*, not a tuning problem. The terminal lives in a cross-document `<iframe>` it does not own, which forces every mobile-critical signal — keyboard height, scroll, focus — to be reconstructed via heuristics and `postMessage`. The highest-leverage fix is to make the terminal first-party: render `xterm.js` directly in the dashboard page and attach to tmux over our own WebSocket+PTY, dropping ttyd and the iframe.**

tmux is **not** in question — it is how every agent is made detectable/multiplexable, and it is orthogonal to the frontend. ttyd was a reasonable out-of-the-box choice; it is the swappable piece. The recommendation is a **phased migration** (§6) that can be de-risked behind a feature flag and validated on staging before it touches production.

Why this is forced rather than preferred: on **iOS Safari the on-screen keyboard is undetectable by any CSS mechanism** — only the JavaScript `visualViewport` API reveals it, and that API is unreliable for the *parent* document precisely when focus is inside a cross-document iframe (§2). No amount of heuristic layering removes that constraint; only owning the document does.

---

## 1. The problem, restated from first principles

As it was; it still describes `UPTELIER_TERM=ttyd`.

Uptelier today is two documents:

1. **Parent** (`public/index.html`) — the dashboard: session list, keybar, file browser, gesture overlays.
2. **Child iframe** — ttyd's page, into which `server.js` injects `touch-scroll.js` + `terminal-theme.js` before `</body>`. ttyd renders `xterm.js`.

Everything mobile-hard happens at the **seam** between these two documents:

| Symptom | Proximate cause | Root cause |
|---|---|---|
| Keyboard collapses / blank band; keybar desyncs | Parent reconstructs keyboard height from up to 5 heuristic signals; they disagree | `visualViewport` doesn't fire for the parent when focus is in the iframe, so the truth has to be relayed over `postMessage` and guessed |
| Touch scroll fails / sticks | `touch-scroll.js` turns finger drags into synthetic SGR mouse-wheel escapes fed into xterm's **private** `term._core.coreService` API | The script can't use a normal scroll because it's a guest in a document it doesn't control; it pokes private internals that can break on any xterm/ttyd bump |
| Viewport meta rewrite is a no-op | `touch-scroll.js` rewrites the iframe's `<meta name=viewport>` | **Browsers ignore viewport metas inside iframes** — only the top document's viewport governs sizing for *both* documents |
| UI jank | High-frequency TUI repaints + gesture work crossing the iframe boundary | Cross-document message passing on every keystroke/scroll, plus no control over xterm's render backend |

The four "proximate causes" are all the *same* root cause wearing different hats: **the terminal is a guest in a frame it does not own.** That is the thing to fix.

---

## 2. Research findings — what the platform actually allows (2025–2026)

These are the load-bearing facts. Citations in §8.

### 2.1 The soft keyboard is undetectable in CSS on iOS
- **iOS Safari / WebKit:** when the virtual keyboard opens, **only the *visual* viewport shrinks.** The layout viewport, the ICB, and all viewport units (`vh`, **`dvh`**, `svh`, `lvh`) stay at their full, keyboard-closed values. ⇒ There is **no CSS-only way to know the keyboard is open on iOS.** `dvh` reached Baseline (June 2025) but explicitly **does not** react to the keyboard.
- **Android Chrome / Blink:** *both* visual and layout viewports shrink; viewport units recompute. So `dvh` *does* react to the keyboard on Android — but not on iOS, so it can't be the cross-engine answer.

### 2.2 The modern keyboard APIs are Chromium-only
- **VirtualKeyboard API** (`navigator.virtualKeyboard`, `overlaysContent`, `geometrychange`, `env(keyboard-inset-*)`): **Chromium-only. WebKit has shipped none of it in ~6 years.** Unusable as a primary mechanism for an iOS-first app.
- **`interactive-widget` viewport key** (`resizes-visual` / `resizes-content` / `overlays-content`): Chrome 108+, Firefox 132+. **Safari: not supported.** Default on Chromium is `resizes-visual`.

### 2.3 `visualViewport` (JS) is the only cross-engine signal — and the iframe breaks it
- `window.visualViewport` `resize`/`scroll` events are the **only mechanism that reports keyboard height on both engines.** This is what the current code already leans on.
- **The catch:** when the focused editable element is inside a *cross-document* iframe, the **parent's** `visualViewport` events are unreliable/absent — the parent can't see the keyboard the child raised. That is the precise failure `touch-scroll.js` works around by relaying `uptelier:kb` over `postMessage`. The relay is fragile (latching, staleness, 5-signal arbitration; see `soft-keyboard-debug.md` §3 H1–H6).
- iOS 26 additionally has a live `visualViewport.offsetTop`-doesn't-reset-on-dismiss bug — even first-party code must defensively clamp, but first-party at least *receives* the events.

**Consequence:** The single hardest requirement (know the iOS keyboard height) is solvable **only** with `visualViewport`, and `visualViewport` is reliable **only** when the focused terminal is first-party. Owning the document is therefore not an optimization — it is the prerequisite that makes the one viable API work.

### 2.4 xterm.js on mobile is a known weak spot — and that's independent of ttyd
- xterm.js has **no dedicated touch handling**; touch scroll, selection-without-focus, the hidden helper-textarea focus that raises the keyboard, and Android predictive-text all have long-standing open issues. On iOS, starting a scroll *on text* mis-selects instead of scrolling.
- Mature mobile web terminals **patch xterm.js** to cope: **sshx ships a forked xterm.js** (`ekzhang/sshx-xterm.js`, a `PATCHES.md` of mobile/selection fixes) rendered **first-party** (React + WebGL, no iframe), with its own PTY-over-WebSocket tunnel. That is essentially the target architecture for Uptelier.
- Takeaway: going first-party doesn't *eliminate* xterm mobile quirks, but it lets us apply the same well-trodden patches **in our own document** instead of fighting them across an iframe boundary with private APIs.

### 2.5 The web-terminal field all converges on "xterm.js + PTY backend"
- ttyd, wetty, gotty all use xterm.js on the front. The consistent recommendation for a **custom dashboard** is "use xterm.js with a PTY backend" rather than embedding a turnkey server's page. We already proxy a WebSocket and spawn per-session processes — the backend half is largely in place.

---

## 3. Architecture options, compared

| | Mobile-friendliness | Effort | What it buys | Verdict |
|---|---|---|---|---|
| **(a) Keep ttyd-in-iframe, better heuristics** | Capped — the iframe `visualViewport` gap is structural; you're forever arbitrating relayed signals | Low (ongoing) | Incremental stability; never fully solves keyboard desync | **Stopgap only** |
| **(b) ttyd, same-origin, no iframe** | Better keyboard (first-party vv) but ttyd still owns the page/DOM; limited injection surface; still its render loop | Medium | First-party viewport without writing a PTY bridge | Marginal; you inherit ttyd's page either way |
| **(c) First-party xterm.js + own WS/PTY (drop ttyd)** | **Best** — `visualViewport`, native scroll, focus, render backend all first-party and ours to tune | **Medium-high** | Removes the iframe seam entirely; one document; standard APIs; matches sshx/VS Code-web | **Recommended** |
| **(d) Swap to another turnkey server (wetty/gotty/sshx)** | Same iframe/embedding tradeoffs as ttyd unless self-rendered | Medium | Little over (c); adds a dependency | Not worth it |

**Recommendation: option (c)**, reached in phases (§6) with (a) as the holding pattern until (c) ships behind a flag.

### Why (c) is tractable here
- The server **already** runs `http-proxy` with `ws:true` and spawns a per-session process per `session:index` (`lib/ttyd-manager.js`). Replacing ttyd means: add a `ws` server + a PTY (`node-pty` running `tmux attach-session -t <session>:<index>`, the same target ttyd attaches to today) and serve our own `xterm.js` bundle from `public/`. The session-lifecycle, port/þrocess bookkeeping, and auth/netguard layers stay.
- The mobile glue we delete is substantial: the iframe; the HTML-buffering script injection (`server.js` `proxyRes`); the viewport-meta rewrite; the `postMessage` keyboard relay and its 5-signal arbitration; the synthetic-SGR scroll into `term._core.coreService`. All of it collapses into first-party event handlers.

---

## 4. The first-party mobile playbook (applies after option (c))

Once xterm.js is first-party, here is the concrete keyboard/scroll/perf recipe. Each part ends with what was built.

### 4.1 Keyboard tracking — single source of truth
- **Primary, both engines:** subscribe to `window.visualViewport` `resize`+`scroll`. Keyboard height = `layoutViewportHeight - visualViewport.height - visualViewport.offsetTop`, clamped `>= 0`, with the iOS-26 offsetTop-reset guard. Pin the keybar with `transform: translateY()` off the visual-viewport top (the well-documented "position with top, translate -100%" pattern) rather than `bottom`, which lags on iOS.
- **Progressive enhancement on Chromium:** set `interactive-widget=resizes-content` *or* adopt `navigator.virtualKeyboard.overlaysContent = true` and anchor the keybar with `env(keyboard-inset-height)`. Feature-detect; never assume.
- **Delete** the multi-signal arbitration. First-party `visualViewport` removes the reason it existed. Keep one small fallback: a manual "pin" escape hatch, but auto-clear it on a real `open:false` so it can't masquerade as a keyboard (the H4 foot-gun in `soft-keyboard-debug.md`).
- **Focus determinism:** on session-enter and after each keybar tap, call `term.focus()` inside the user-gesture task so iOS actually raises the keyboard (this is now a direct call, not a `postMessage` round-trip).

**As built:** `keyboardGap()` and the `visualViewport` handler in `public/index.html`. `interactive-widget=resizes-content` is set, so on Android the page itself gets shorter; the handler sees that from `innerHeight`, while the terminal has the focus. The pin clears itself once the keyboard has closed.

### 4.2 Touch scroll — native, not synthesized
- Let xterm's own viewport scroll; drive it with real wheel/scroll, not synthetic SGR escapes into private internals. Where tmux copy-mode scrollback is wanted, gate it explicitly (e.g. a "history" affordance) instead of overloading every drag.
- `overscroll-behavior: contain` on the terminal region to kill pull-to-refresh and scroll chaining; `touch-action` tuned so vertical drags scroll and the custom selection gesture is opt-in (long-press), removing the page-scroll vs scrollback vs selection three-way conflict.
- Passive listeners except where `preventDefault` is genuinely needed; keep the no-pinch/no-double-tap-zoom guards.

**As built:** every drag scrolls; there is no separate history mode. `nativeScrollStep()` sends wheel events to a program that uses the mouse, scrolls xterm's own scrollback with Uptelier's engine, and uses copy-mode for a plain shell in tmux. A long press opens the copy view. Pinching in the messages view changes the text size.

### 4.3 Performance
- Use the **WebGL** render addon on phones with a **canvas** fallback (feature-detect context loss). Mobile GPUs handle a glyph-atlas terminal well; DOM rendering is the jank source.
- Throttle/coalesce PTY output to animation frames; cap scrollback. No cross-iframe `postMessage` on the hot path anymore.

**As built:** WebGL, with xterm.js's DOM renderer as the fallback, and 5000 lines of scrollback. A page that can't keep up gets the screen as it is now instead of the backlog (`lib/native-term.js`).

### 4.4 Device & responsive strategy — phone, tablet, desktop

**Decision: one app, one origin, one port — responsive + capability-adaptive. No per-device ports. No UA redirect.**

The Android and desktop experiences are *extensions of the same app*, not separate builds. They talk to the same tmux backend and differ only in **presentation and input affordances** — exactly what media queries + runtime capability detection handle. Two properties make multi-variant hosting actively harmful:

1. **Single-port exposure is a security property** (per the README): per-session terminals bind localhost-only behind the one public port, gated by netguard/Tailscale. A second variant on a second port doubles the attack surface and gives netguard a second thing to police.
2. **It's a PWA** with one `manifest.webmanifest` `start_url` and one install identity. Separate ports/origins fragment "Add to Home Screen" into two installs/icons/scopes; a redirect from the `start_url` also fights the standalone scope.

**Why not a UA auto-redirect:** UA sniffing is static at load (can't react to a desktop window dragged narrow, a phone rotated, or a tablet docked to a keyboard), **iPadOS Safari reports as desktop macOS** (tablets routed wrong), and it breaks the PWA scope. If a manual override is wanted, use a **persisted compact/expanded toggle** (localStorage), not a hard redirect.

**Adapt on capability, never on device name.** Once xterm.js is first-party (§3 option c), this is just CSS/JS:

| Signal | Drives |
|---|---|
| `pointer: coarse` / no physical keyboard | Show the **keybar** + touch gestures; raise soft keyboard on focus |
| `pointer: fine` + `hover` (desktop) | **Hide the keybar**; enable real keyboard shortcuts, mouse-wheel scrollback, native selection/clipboard |
| viewport width | Phone: one focused session. Wide: persistent session list **alongside** the terminal; eventually a multi-pane grid |

Per class:
- **Android** — same "mobile" layout as iOS, but Blink *does* support the modern keyboard APIs (`interactive-widget`, VirtualKeyboard API, layout-viewport resize so `dvh` reacts). **Progressively enhance:** use them when present, fall back to `visualViewport` where absent. The keybar still earns its place (soft keyboards lack Esc/Ctrl/arrows). No separate Android variant.
- **Desktop** — purely *additive*: the entire soft-keyboard problem class **disappears** (hardware keyboard, no keyboard insets). Gains: shortcuts, wheel scroll, clipboard, room for multiple sessions. Reached by widening the same layout and hiding touch-only chrome.

**The one legitimate exception:** if desktop ever becomes a genuinely different product (a multi-pane IDE-like grid sharing almost no layout with the phone), prefer a **route within the same origin/port/PWA** (`/` vs `/grid`) with a soft, user-overridable hint — never a separate port.

This is the right framing for Phase 2 (§6): "render responsively across phone → tablet → desktop with capability-gated chrome," not "build a mobile terminal." The visual audit found the app has **no width breakpoints and no landscape handling** today, so this is the missing responsive layer extended up the size range — not new architecture.

**As built:** one app on one port. From 900 px wide the list is a fixed column beside the terminal (`public/style.css`); below that it is a drawer. With a mouse the key bar is hidden and sits in the **⋮** menu.

---

## 5. Design review — non-architecture issues found

The state in June 2026. Most of it has been fixed since; §7 says by which change.

A full visual + interaction audit ran alongside this strategy. The high-severity, ship-soon items (each becomes a tracked issue — see §7):

**Accessibility / correctness (highest)**
- `--text-dim: #93a1a1` on Solarized `--surface #eee8d5` is **~2.2:1** (WCAG AA needs 4.5) — used for paths, file meta, settings hints, breadcrumbs: effectively unreadable. Light-theme orange accent `#ea580c` on white is **~3.6:1** for `^C`/error/badge **text**.
- **No `prefers-reduced-motion`** anywhere — the bell-alert pulses run `infinite` (vestibular + battery concern).
- Touch targets below the 44px floor: `.crumb` breadcrumb (~22px), and the PWA-standalone mode drops *every* control to 40px (`--btn-tap:40px`) in the primary usage mode. `.key` keybar height is a fixed 40px.

**Consistency / tokens (high-value cleanup)**
- No design-token scale: 14+ ad-hoc font sizes, radii `3–14px`, drifting shadow alphas, a 9-rung undocumented z-index ladder. Introduce `--fs-*`, `--space-*`, `--radius-*`, `--shadow-*`, `--z-*`.
- Duplicated component shells: the two modal/sheet scrims are byte-identical; the bordered icon-button recipe is defined 4× (`.btn-header`/`.btn-back`/`.btn-scroll`/`.fb-overlay-btn`); primary-button and close-"×" patterns diverge. Collapse into `.sheet`, `.icon-btn`, `.btn-primary`, `.btn-close`.
- `<meta name="theme-color">` is hardcoded to Midnight regardless of selected theme; update it from the appearance controller.

**Polish**
- No `:focus-visible` states (keyboard/desktop focus invisible). Fetch errors render into the grey `.empty-state` and are indistinguishable from "empty." Iconography mixes HTML entities, emoji, and text glyphs (the mute feature alone uses 3 emoji) — none of it themes; move toward one inline-SVG set.

**Interaction (highest)**
- **Silent failures:** the toast container lives *inside* the hidden `#session-view`, so create/mute/kill error toasts mount in an inactive container and are never seen (and `aria-live` is lost). Tapping a session shows nothing for ~2.4s (no loading state) so users re-tap; `openSession` and `killWindow` swallow errors. → #50
- **Stranded tmux copy-mode** swallows keybar/macro keystrokes (two desynced scroll systems with independent copy-mode tracking). → #51
- **`addCustomMacro` uses `prompt()`/`alert()`**, which no-op on Brave iOS — a browser the app already works around everywhere else. → #52
- **Android hardware Back** exits the whole PWA from any overlay/modal (no history state pushed). → #53
- **Keybar modifiers** leak across sessions and are silently dropped on non-mappable keys; the manual keybar **pin** is a persistent trap (320px floor with the keyboard closed). → #54

---

## 6. Phased migration path

Each phase is independently shippable and reversible. (a) keeps production stable throughout. Where each one stands is in [What was built](#what-was-built).

- **Phase 0 — Decide & spike (this doc + a throwaway branch).** Stand up xterm.js first-party against one tmux window over a `ws`+`node-pty` bridge on staging. Goal: prove the keyboard tracks via first-party `visualViewport` with zero `postMessage`. Exit criteria: keybar pins correctly on iOS Safari tab **and** installed PWA, and on Android Chrome, across the `soft-keyboard-debug.md` §7 repro sequence.
- **Phase 1 — Backend bridge.** Productionize the PTY/WS endpoint beside the existing proxy (don't remove ttyd yet). Reuse `TtydManager`'s lifecycle/port bookkeeping for PTY processes; keep auth/netguard untouched. Feature-flag: `UPTELIER_TERM=native|ttyd`.
- **Phase 2 — First-party terminal UI.** Render xterm.js in the dashboard document; port theming (`terminal-theme.js`) and the keybar to talk to the terminal directly. Apply the mobile playbook (§4). Land the sshx-style xterm patches as needed.
- **Phase 3 — Cut over & delete.** Flip the flag default to `native` on staging, soak, then production. Remove the iframe, the script-injection in `server.js` `proxyRes`, the viewport-meta rewrite, the 5-signal keyboard arbitration, and the synthetic-SGR scroll. Keep ttyd behind the flag for one release as a rollback, then remove.
- **Phase 4 — Regression fence.** Add a `scripts/e2e.js` assertion that fakes a keyboard and checks `kb-open ⇔ keybar pinned` in both `display-mode: standalone` and tab (closes the gap `soft-keyboard-debug.md` §6 calls for).

Design-review fixes (§5) are **not** blocked on the migration — they ship in parallel against the current UI and carry forward.

---

## 7. Issues to file

Filed on GitHub; this doc is the umbrella (epic **#49**). What the history of the code shows for each:

| Issue | In the code |
|---|---|
| #49 | #58 and #74; deleting the ttyd path is open |
| #50 | #115 |
| #51 | no change names it. Typing and keys now leave copy-mode first (`_live()` in `lib/terminal-backend.js`) |
| #52 | #79 |
| #53 | #116 |
| #54 | #81 |
| #55 | #117 |
| #56 | #128 |
| #57 | #118 |

As they were filed:

- **#49 — [Epic] Mobile re-architecture: first-party xterm.js, drop the ttyd iframe.** Owns Phases 0–4; links here.
- **#50 — UX: silent action failures** — toasts in a hidden view; no loading/error feedback on session open & kill.
- **#51 — UX: tmux copy-mode gets stranded** and swallows keybar/macro input.
- **#52 — UX: custom-macro creation uses `prompt()`/`alert()`** — no-ops on Brave iOS.
- **#53 — UX: Android hardware Back exits the PWA** from overlays/modals.
- **#54 — UX: keybar modifiers leak/dropped; manual pin is a persistent trap.**
- **#55 — a11y: WCAG contrast failures, missing reduced-motion, `:focus-visible`, sub-44px touch targets, static `theme-color`.**
- **#56 — Refactor: design tokens + dedupe duplicated component shells.**
- **#57 — Polish: distinct error state, unify iconography toward inline SVG, landscape keybar.**

---

## 8. Sources

- VirtualKeyboard API & WebKit non-support — [MDN](https://developer.mozilla.org/en-US/docs/Web/API/VirtualKeyboard_API), [Chrome for Developers](https://developer.chrome.com/docs/web-platform/virtual-keyboard), ["The Virtual Keyboard API Is Broken Where It Matters Most"](https://zouhir.org/blog/virtual-keyboard-api/)
- `interactive-widget` support & semantics — [HTMHell advent](https://www.htmhell.dev/adventcalendar/2024/4/), [Chrome for Developers blog](https://developer.chrome.com/blog/viewport-resize-behavior), [WebKit bug 259770](https://bugs.webkit.org/show_bug.cgi?id=259770)
- iOS vs Android keyboard viewport behavior & `dvh` not reacting to keyboard — [bramus/viewport-resize-behavior explainer](https://github.com/bramus/viewport-resize-behavior/blob/main/explainer.md), [franciscomoretti](https://www.franciscomoretti.com/blog/fix-mobile-keyboard-overlap-with-visualviewport)
- `visualViewport` for pinned toolbars; iOS 26 offsetTop bug — [Apple Developer Forums thread 800125](https://developer.apple.com/forums/thread/800125), [saricden](https://saricden.com/how-to-make-fixed-elements-respect-the-virtual-keyboard-on-ios), [mathix.dev](https://mathix.dev/blog/fix-html-elements-on-top-of-the-ios-keyboard-using-html-css-js)
- xterm.js mobile limitations — [#5377 touch usability](https://github.com/xtermjs/xterm.js/issues/5377), [#3613 iOS scroll-on-text](https://github.com/xtermjs/xterm.js/issues/3613), [#2403 predictive keyboard](https://github.com/xtermjs/xterm.js/issues/2403), [#1101 mobile support](https://github.com/xtermjs/xterm.js/issues/1101)
- sshx architecture & forked xterm.js — [sshx.io](https://sshx.io/), [ekzhang/sshx-xterm.js](https://github.com/ekzhang/sshx-xterm.js/)
- Web-terminal landscape (ttyd/wetty/gotty all xterm.js; "xterm.js + PTY for custom dashboards") — [ttyd](https://github.com/tsl0922/ttyd), [HN comparison](https://news.ycombinator.com/item?id=27326536)

---

*Companion docs: [`soft-keyboard-debug.md`](soft-keyboard-debug.md) (the diagnostic HUD and decision matrix; the matrix is about the ttyd path), [`pwa.md`](pwa.md), [`touch-scroll.js`](touch-scroll.js).*
