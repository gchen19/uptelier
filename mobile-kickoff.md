# Next-session kickoff — first-party terminal spike → staging

**Status:** done. This was the work order for one session in June 2026; it was merged as #58, and #74 made the result the default in July. Kept as a record: line numbers, "today" and "default" below are from then.

## What was built

For how it works now, see [mobile-strategy.md](mobile-strategy.md#what-was-built), [On the phone](docs/phone.md) and [Terminals and devices](docs/terminals.md).

- **As planned:** `lib/native-term.js`, the `/ws/term/:session/:index` route behind the same guard, `node-pty` and `ws`, xterm.js in `public/vendor/xterm/`, and the `UPTELIER_TERM` setting.
- **The default is `native` now.** `UPTELIER_TERM=ttyd` brings the old way back; see [`.env.example`](.env.example).
- **Size:** the device used last sets the size of the terminal, not the smallest one.
- **The key bar** still sends its keys as requests (`/api/key`, `/api/action`, `/api/macro`), not over the terminal's WebSocket.
- **Not built:** the canvas addon (xterm.js's DOM renderer is the fallback) and the VirtualKeyboard API.
- **Still open:** deleting the ttyd path, Phase 3 of the strategy.

---

**Goal of the next session:** stand up the first-party `xterm.js` + `node-pty` + WebSocket terminal path **behind a feature flag**, render it without an iframe, prove the soft keyboard tracks via first-party `visualViewport` with **zero `postMessage`**, and **deploy it to the staging server** for on-device validation.

**Definition of done**
- `UPTELIER_TERM=native` serves a working terminal for at least one tmux window, rendered first-party in the dashboard page (no iframe, no ttyd in the loop for that path).
- Keyboard + keybar track correctly on **iOS Safari tab, installed PWA, and Android Chrome** across the repro sequence below.
- ttyd path is **untouched and default** (`UPTELIER_TERM=ttyd`) — this is additive and reversible.
- Running on **staging** (`uptelier-staging.service`, port 7883) via the `deploy-staging` skill, with `UPTELIER_TERM=native` set in staging `.env`.

**Scope boundary (do NOT do this session):** do not remove the iframe, the `proxyRes` injection, the viewport-meta rewrite, the 5-signal arbitration, or the synthetic-SGR scroll. That deletion is **Phase 3** and only happens after staging soak. This session is **Phases 0–2 core**, flag-gated.

---

## Load first (context)

- **Epic / tracker:** [#49](https://github.com/gchen19/uptelier/issues/49) — the phased plan; this session executes the Phase 0 spike folded into Phase 1–2.
- **Strategy:** `mobile-strategy.md` — §3 (why option (c)), §4 (the first-party keyboard/scroll/perf playbook — *this is the spec*), §4.4 (responsive/device decision), §6 (phases).
- **Tactical fallback (still live for the ttyd path):** `soft-keyboard-debug.md` — §7 is the **on-device repro sequence** to validate against.
- **Deploy:** the `deploy-staging` skill. Staging runs `UPTELIER_DEBUG=1` already (HUD available).

**Decisive facts that shape the implementation** (from §2): iOS exposes the keyboard **only** via JS `visualViewport` (no CSS, no VirtualKeyboard API, no `interactive-widget` on WebKit). Android Blink supports the modern APIs — progressively enhance. First-party is what makes `visualViewport` reliable.

---

## Preflight

- **New deps:** `node-pty` and `ws` (neither is in `package.json` today). `node-pty` is a **native module** — it compiles on `npm install`. The CI/CD runner is **self-hosted** (see memory `uptelier-cicd-infra`), so confirm build toolchain (`make`, `g++`, Python) is present on the runner before relying on the deploy. Pin versions; commit `package-lock.json`.
- **xterm:** vendor `@xterm/xterm` (v5+ scoped package) + `@xterm/addon-fit` + `@xterm/addon-webgl` into `public/vendor/xterm/` (mirrors how `public/vendor/three` is handled — no build step). Do **not** reuse ttyd's inlined copy.

---

## Build plan (ordered)

### A. Backend bridge — `lib/native-term.js`
A small module that, given a `ws` connection for `session:index`, spawns a PTY and pipes both ways. Mirror ttyd's exact tmux invocation (`lib/ttyd-manager.js:47`):

```js
const pty = require('node-pty');
// command identical to what ttyd attaches today:
const term = pty.spawn('tmux', ['attach-session', '-t', `${session}:${index}`], {
  name: 'xterm-256color', cols, rows, env: process.env, cwd: SESSION_CWD,
});
term.onData(d => ws.readyState === ws.OPEN && ws.send(d));
ws.on('message', m => term.write(m));        // stdin (+ a small JSON control channel for resize)
ws.on('close', () => term.kill());
// resize: client sends {type:'resize',cols,rows} -> term.resize(cols, rows)
```
- Reuse `TtydManager`-style lifecycle/bookkeeping (one PTY per `session:index`, clean up on close/exit). Consider a thin `NativeTermManager` parallel to `TtydManager`.
- **tmux caveat:** `attach-session -t name:index` negotiates size to the smallest attached client (same as today with ttyd). Acceptable for the spike; note per-client sizing (grouped session / `aggressive-resize`) as a follow-up, don't solve it now.

### B. Wire into `server.js`
- WebSocket upgrades **bypass Express** and are handled at `server.on('upgrade', ...)` (`server.js:1050`), already gated by `netguard.upgradeAllowed(...)` (`:1051`). **Branch there:** if `UPTELIER_TERM==='native'` and the path matches the native route (e.g. `/ws/term/:session/:index`), hand the socket to `ws`'s `handleUpgrade` → `lib/native-term.js`; **else** fall through to the existing `proxy.ws(...)` (`:1059`). Keep netguard in front for **both** paths — same auth as today.
- Add a flag: `const TERM_BACKEND = process.env.UPTELIER_TERM || 'ttyd';`. Add a `POST /api/terminal/...` branch (or a new `GET /api/term-info`) that returns `{backend:'native'}` so the client knows which path to take instead of allocating a ttyd port.
- `express.static(public)` (`:378`) already serves `public/vendor/...` — no new static route needed.

### C. Frontend — `public/index.html`
- Add a native-terminal renderer alongside the iframe. The `openSession` flow (`:1287`) currently: `POST /api/terminal` → `waitForTtyd` (`:1252`) → set `frame.src` (`:1307`). **Branch on backend:** for `native`, skip `waitForTtyd`/iframe; instead instantiate `new Terminal()` (+ FitAddon + WebGL addon w/ canvas fallback) into a `#terminal-native` container and open a `WebSocket` to `/ws/term/${session}/${index}`. Wire `term.onData → ws.send`; `ws.onmessage → term.write`; `FitAddon.fit()` on resize → send `{type:'resize'}`.
- **Address #50 while here:** switch to session-view + show a loading state **immediately** on tap (don't wait ~2.4s), and move the toast container to body root.
- Keep the **keybar** working against the first-party term: it now calls `term.focus()` / writes sequences directly (or via the ws control channel) instead of hitting `/api/key|action|macro` + `postMessage`. Reset `modState` on session enter (#54).

### D. Keyboard + scroll, first-party (the §4 playbook)
- **Keyboard:** one source of truth — subscribe to `window.visualViewport` `resize`+`scroll`; `kbHeight = layoutH - vv.height - vv.offsetTop` clamped ≥0, with the iOS-26 offsetTop-reset guard. Pin the keybar with `transform: translateY()` off the visual-viewport top. **Delete the 5-signal arbitration for the native path.** Keep a manual pin escape hatch that auto-clears on a real `open:false`.
- **Progressive enhancement (Android/Chromium):** feature-detect `navigator.virtualKeyboard` → `overlaysContent=true` + `env(keyboard-inset-height)`; otherwise fall back to `visualViewport`.
- **Scroll:** native xterm viewport scroll (no synthetic SGR into `term._core`). `overscroll-behavior: contain` on the terminal region; `touch-action` so vertical drags scroll and selection is opt-in (long-press). Keep no-pinch / no-double-tap-zoom guards.
- **Focus determinism:** call `term.focus()` inside the user-gesture task on session-enter and after keybar taps so iOS raises the keyboard.

### E. Flag + env
- Document `UPTELIER_TERM=native|ttyd` (default `ttyd`) in `.env.example` near the `TTYD_*` block.
- Staging `.env`: set `UPTELIER_TERM=native` (keep `UPTELIER_DEBUG=1` for the HUD).

---

## Validate on staging

1. Deploy the branch to staging with the `deploy-staging` skill.
2. Set `UPTELIER_TERM=native` in staging `.env`; restart `uptelier-staging.service`.
3. On a phone over the tunnel, run the `soft-keyboard-debug.md` §7 sequence for **each shell** (Safari tab, installed PWA, Android Chrome):
   open session → tap terminal → type a char → tap a keybar key (Esc) → dismiss keyboard → re-tap.
4. **Acceptance:** keyboard raises on focus; keybar pins flush above it (no blank band, no desync); typing reaches the agent; swipe scrolls scrollback smoothly; rotate + PWA both hold. Compare against the ttyd path (flip the flag) to confirm parity-or-better.

**Acceptance gate to advance the epic:** if the keyboard tracks cleanly first-party across all three shells, mark Phase 0 done on #49 and proceed to harden Phase 1/2. If not, capture HUD snapshots and triage — but note the failure mode should now be *first-party* (real `visualViewport` numbers), not an iframe relay artifact.

---

## Known risks / watch-items
- **node-pty native build on the self-hosted runner** — verify toolchain before the deploy can succeed; this is the most likely blocker.
- **tmux client size negotiation** (smallest-client wins) — acceptable for the spike; don't rabbit-hole on per-client sizing.
- **Auth parity** — the native ws route MUST stay behind `netguard.upgradeAllowed`; don't open a second unguarded socket.
- **xterm version drift** — vendor a pinned `@xterm/xterm`; don't depend on ttyd's bundled copy.
- **WebGL on older mobile GPUs** — keep the canvas-addon fallback wired and feature-detect context loss.

## Land it
- Work on `feature/soft-keyboard-debug` (or branch `feature/native-terminal` off it). Commit incrementally: deps → backend → wiring → frontend → keyboard.
- Open a PR into `main` when staging validation passes; **do not** flip the prod default to `native` this session (that's Phase 3, post-soak).
- Update #49's Phase checkboxes as each lands.
