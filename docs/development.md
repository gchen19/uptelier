# Development

```bash
npm run screenshot     # capture iPhone-emulated PNGs of every keybar state → screenshots/
npm run e2e            # smoke + key-endpoint assertions (Playwright)
npm run e2e:viewers    # every file viewer: open, change the file, Ask the agent
npm run monkey -- --seed=7 --profile=desk   # random taps, typing and outages, everything checked after each step (options: e2e/monkey.js)
```

What the tests don't cover, and what nobody has tried yet, is in [limitations.md](limitations.md). A change that adds to it or takes from it updates that page.

The e2e suite (~80 assertions) covers the UI (list view, swipe-to-delete, session view), the create-session modal (+ button → modal → POST → tmux window exists), the kill flow (swipe → Kill → confirm modal → Cancel preserves / Confirm deletes, plus a synthetic-`TouchEvent` regression that catches iOS WebKit's tap-on-revealed-Kill-button silently dropping the click), PWA install criteria (manifest reachable + correct `application/manifest+json` MIME + required fields, service worker becomes active with scope `/`, offline page reachable), every `key-*` endpoint, the chord-endpoint allowlist (including malicious-input rejection), the macro endpoint (length + control-char rejection), the image upload endpoint (happy path, adversarial filename sanitization, MIME rejection, 10 MB cap, HEIC byte-for-byte round-trip), the file browser endpoints (listing with secret/symlink exclusion, path-traversal and symlink-escape rejection, deny-list enforcement, image/SVG content-type safety, per-format model byte round-trip + download-fallback, the lazily imported three.js model-viewer module loading in-browser and parsing a generated unit-cube fixture in each supported format to a correct bounding box — plus refusing an external-reference `.gltf`, a Draco `.glb` and a `.step` with an explicit message — inline size cap, session/index validation), and round-trips for `Ctrl+C` / `Ctrl+R` / `Ctrl+W` / `/plan-test-xyz` against a throwaway tmux window that's killed on exit.

Every throwaway tmux window the suite creates runs `scripts/lib/fixture-shell.sh` rather than your login shell: `env -i` + `bash --noprofile --norc`, a two-character `PS1`, and completion disabled via `scripts/lib/fixture.inputrc`. The pane's contents *are* the assertion surface here, so it has to be the same pane on every machine — inheriting the developer's bash left the suite with a 7-failure floor on macOS (a hostname prompt that wrapped upload paths at 80 columns, and readline 5.2 turning an S-Tab into a blocking "Display all 2528 possibilities?"), which made it useless as a local pre-push gate (#125).

When the server is running, a save of `public/index.html`, or of a script or style sheet it names with `?v=auto`, is announced to connected browsers as an SSE event — they reload by themselves, unless you are writing something there. No bundler. The server puts a hash of each file in the place of `auto` (`lib/page.js`), so there is no number to raise when you change one.

In the ttyd fallback backend, `touch-scroll.js` is injected into ttyd's HTML at runtime by the proxy (no build step). Edits apply on server restart. (The native backend renders its own xterm.js client and doesn't use this injection.)

The full design history — the four phases the keybar shipped in (essentials → modifiers → editing → polish) and what shipped in the Phase 4 backlog (iframe bootstrap, snippet macros, custom user macros, settings drawer, per-session prefs, manual pin-high, hold-to-repeat tuning) — lives in [phases.md](../phases.md).

## Recording the demos

```bash
FFMPEG=/path/to/ffmpeg node scripts/demos/record.js              # all four, into docs/demos/
FFMPEG=/path/to/ffmpeg node scripts/demos/record.js part-review  # one
```

Each run starts a server of its own, with its own home folder, project and session daemon in a temp folder, and drives the page in an emulated phone. Your terminals and settings are not touched. The agent is `scripts/demos/agent.js`, which follows a script and needs no account; everything else on screen is the app. The computer's name is replaced by "workshop". To change what a demo shows, edit `scripts/demos/stories.js`. It needs Playwright's Chromium and an ffmpeg with libx264, and doubles as a check: a step that no longer works stops the recording.
