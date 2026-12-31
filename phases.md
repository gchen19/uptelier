# Mobile Keyboard Support — Phases

Status: phases 0 to 4 are built, all in May 2026. The text below is the plan and
the notes made while building it.

## What was built

How the bar works today: [Mobile keybar](docs/phone.md#mobile-keybar),
[Snippet macros](docs/phone.md#snippet-macros) and
[Settings drawer](docs/phone.md#settings-drawer-long-press-).

| Phase | Status | Different from the plan |
|---|---|---|
| 1, essentials | built | also ↵. `Ctrl+C` is `^C` |
| 2, modifiers | built, but only for keys on the bar | tap cycles off, once, locked. There are no keys for `Ctrl+R`, `Ctrl+D` and `Ctrl+L`, and an armed `Ctrl` doesn't reach a letter typed on the phone's keyboard |
| 3, editing | built | also ⌫, which repeats while held |
| 4, polish | every item below | see the next points |

What has changed since:

- **One row** that you swipe, plus a panel behind **⋯** that floats over the
  terminal and holds the editing keys and the macros (#192). "Row 2", "row 4" and
  the `/` button below are from before that.
- **The bar belongs to the raw terminal.** In the messages view, which a touch
  device starts with, a shorter strip of keys takes its place (`#chat-keys`).
- **Any engine.** Keys go through `backend.sendKeys()` and `sendChord()`
  (`server.js`, `lib/terminal-backend.js`), not straight to `tmux send-keys`.
- **The keyboard is found without an iframe** (#74): the terminal is part of the
  page, so the page's own `visualViewport` tells. Everything below about iframe
  messages and the 400 px floor applies only to `UPTELIER_TERM=ttyd`. See
  [mobile-strategy.md](mobile-strategy.md).
- **The pin ends by itself** when the keyboard closes, and a badge on the bar
  shows it and takes it off (#81).
- **Making a macro** asks in the app's own dialog, because some browsers block
  `prompt()` (#79).

## Why

`uptelier` serves a mobile-first web shell over a tmux-backed terminal
(`claude-hub`, `gemini-hub`, `copilot-hub`). The OS soft
keyboard on iOS/Android exposes letters, digits, punctuation, Enter, and
Backspace. That's not enough to drive Claude Code's TUI (or Gemini/Copilot
CLIs): they all depend on Esc, Tab, Shift+Tab, arrows, Ctrl-chords, and
Esc-Esc for rewind. Mobile browsers do not let a web app install custom
keys into the OS keyboard, so we render our own key strip and route taps
through `tmux send-keys` via the existing `/api/action/...` pathway.

## Architecture (shared by all phases)

The original plan. The three states are still there.

- **Server** — extend `ALLOWED_ACTIONS` in `server.js` with one entry per
  key/chord. Each entry is a thin wrapper around `tmux send-keys -t <target>
  <KEY>`. tmux accepts named keys (`Tab`, `Escape`, `Up`, `BSpace`, etc.)
  and chords (`C-c`, `S-Tab`, `M-Enter`).
- **Client — three-state collapsible bar.** The key bar is *not* a
  persistent strip; that fights the soft keyboard for real estate. It
  has three states:
  1. **Collapsed pill** — a 44×44 FAB in the bottom-right corner with a
     ⌨ glyph. Default state when reading output. Costs almost no screen
     real estate; title header stays untouched.
  2. **Expanded standalone** — user taps the FAB, key row slides up from
     the bottom of the viewport. Used when navigating without typing
     (e.g., arrowing through Claude's plan-mode picker).
  3. **Expanded keyboard-attached** — soft keyboard opens, key row
     auto-shows pinned to the top of the keyboard. Driven by
     `window.visualViewport`. Always-on when typing — zero discovery
     cost. This is the "iOS keyboard accessory" pattern used by
     Termius / Blink.
  State transitions: tap FAB toggles standalone; visualViewport.resize
  arms keyboard-attached state and sets a `--kb-bottom` CSS variable.
- **Viewport meta** — `interactive-widget=resizes-content` so the
  keyboard resizes the layout viewport instead of scrolling the title
  off-screen. Combined with `position: sticky; top: 0` on
  `.session-header`, the title stays pinned across keyboard transitions.
- **Touch focus** — each key button uses `ontouchstart` +
  `e.preventDefault()` so taps don't steal focus from the terminal
  iframe and don't toggle the OS keyboard.
- **Testing** — extend `scripts/e2e.js` per phase. For each key, the
  smoke test taps the button and asserts the corresponding `tmux send-keys`
  invocation reached the pane (capture-pane diff, or a fake tmux shim).
  `scripts/screenshot.js` should snapshot the bar in each of the three
  states (collapsed, expanded, keyboard-attached).

## Phase 0 — Baseline (shipped)

What existed before Phase 1:
- `scroll-up` / `scroll-down` / `line-up` / `line-down` → tmux copy-mode + PageUp/Down/Up/Down
- `scroll-exit` → sends `q` (only valid inside tmux copy-mode)
- Touch overlay translates vertical swipes into scroll actions
- Hold-to-repeat helper (`startHold` / `stopHold` in `index.html`)

Limitations Phase 1+ fixes: ESC button only works in copy-mode; no Tab,
arrows, or modifiers available to the running CLI.

## Phase 1 — Essentials

**Goal:** Claude is usable for the common loop (accept/reject prompts,
autocomplete, history navigation, interrupt).

**Keys:** `Esc`, `Tab`, `↑`, `↓`, `←`, `→`, `Ctrl+C`.

**Server (`server.js`, extend `ALLOWED_ACTIONS`):**
```js
'key-esc':    (t) => execFile('tmux', ['send-keys', '-t', t, 'Escape']),
'key-tab':    (t) => execFile('tmux', ['send-keys', '-t', t, 'Tab']),
'key-up':     (t) => execFile('tmux', ['send-keys', '-t', t, 'Up']),
'key-down':   (t) => execFile('tmux', ['send-keys', '-t', t, 'Down']),
'key-left':   (t) => execFile('tmux', ['send-keys', '-t', t, 'Left']),
'key-right':  (t) => execFile('tmux', ['send-keys', '-t', t, 'Right']),
'key-ctrl-c': (t) => execFile('tmux', ['send-keys', '-t', t, 'C-c']),
```

**Client (`public/index.html` + `public/style.css`):**
- Add `<div id="keybar" class="keybar">` inside `#session-view`,
  containing two children: a `.keybar-fab` (collapsed-state pill) and a
  `.keybar-row` (expanded key strip).
- Three-state CSS:
  - `.keybar` (no extra class) → only the FAB shows, fixed bottom-right,
    44×44, semi-transparent over the terminal.
  - `.keybar.expanded` → full-width strip pinned to viewport bottom; FAB
    hidden.
  - `.keybar.expanded.kb-open` → strip pinned to top of soft keyboard
    via `bottom: var(--kb-bottom)`.
- JS sets `--kb-bottom` from
  `window.innerHeight - visualViewport.height - visualViewport.offsetTop`
  on every `resize` and `scroll` event. When `(innerHeight − vv.height) > 100`,
  add `.kb-open` and force `.expanded`. When the keyboard closes,
  remove `.kb-open`; remove `.expanded` unless the user manually pinned it.
- Update viewport meta to include `interactive-widget=resizes-content`.
- Apply `position: sticky; top: env(safe-area-inset-top, 0)` to
  `.session-header` so the title pins to the top of the *resized*
  viewport when the keyboard slides up.
- Buttons fire `sendAction('key-…')` from `ontouchstart`, calling
  `e.preventDefault()` to avoid focus changes.
- Reuse `startHold` / `stopHold` for the four arrow buttons so users can
  hold to repeat (essential for scrolling through long history).
- Replace existing header ESC (`scroll-exit`, which sends `q`) with
  `key-esc` so it works outside copy-mode too. Keep `scroll-exit`
  internally — it's still needed by the touch overlay.

**Acceptance:**
- Can navigate file/command pickers in Claude with arrow buttons.
- Can dismiss permission prompts with Esc.
- Can autocomplete `@` references with Tab.
- Can interrupt a running response with Ctrl+C.
- Title header stays visible when the soft keyboard opens.
- Key bar auto-attaches to the keyboard top in `kb-open` state.
- e2e smoke test passes for each new action; screenshots captured for
  all three bar states.

## Phase 2 — Modifiers and Mode Cycling

**Goal:** Unlock the keys that need modifier state — most importantly
Shift+Tab (cycles plan-mode / auto-accept) and the Esc-Esc rewind menu.

**Keys:** `Shift+Tab`, `Shift+Enter`, `Ctrl+R`, `Ctrl+D`, `Ctrl+L`, `Esc Esc`.

**Approach:** sticky-modifier toggles, not chord-press.
- Add `Ctrl` and `Shift` buttons that toggle an "armed" state in JS.
- When armed, the next regular key tap sends the chord variant
  (`'C-' + key` or `'S-' + key`) via a single tmux send-keys call,
  then disarms.
- Double-tap a modifier to "lock" until tapped again (StickyKeys model).

**Server:** factor the handler so it accepts a modifier + base key:
```js
'key-chord': (t, body) => {
  const seq = body.seq; // e.g. "S-Tab", "C-r", "Escape Escape"
  if (!/^[A-Za-z0-9\- ]+$/.test(seq)) return;
  execFile('tmux', ['send-keys', '-t', t, ...seq.split(' ')]);
},
```
Use a separate `POST /api/key/:session/:index` body endpoint for chords so
the URL doesn't carry the sequence. Allowlist the *base* keys, not the
modifier combinations.

**Esc-Esc** is special — it needs two `Escape` keystrokes back-to-back.
tmux `send-keys Escape Escape` handles this in one invocation, no JS
timing needed.

**Acceptance:**
- Shift+Tab cycles modes in Claude.
- Esc-Esc opens the rewind menu.
- Ctrl+R initiates reverse history search (bash mode).
- Visual indicator shows when a modifier is armed/locked.

## Phase 3 — Text Editing Within the Prompt

**Goal:** edit long prompts on mobile without rewriting from scratch.

**Keys:** `Home` (Ctrl+A), `End` (Ctrl+E), `Delete` forward, `Ctrl+W`
(delete word back), `Ctrl+U` (clear line), `Ctrl+K` (kill to end).

**UI:** a secondary palette accessed via a "…" overflow button on the
main key strip, or a horizontal scroll on the strip itself. These keys
are used less often than Phase 1/2 keys — don't crowd the primary bar.

**Server:** straight `ALLOWED_ACTIONS` entries (`C-a`, `C-e`, `C-w`,
`C-u`, `C-k`, `DC`).

**Acceptance:**
- Can move cursor to start/end of a long prompt.
- Can delete a word at a time with one tap.

## Phase 4 — UX Polish

Not a single feature — a list of issues that show up once Phase 1–3 are
in real use. Items below marked **[shipped]** are done; **[backlog]**
are queued for future passes.

- **[shipped] `visualViewport` handling.** Parent-side listener wired in
  `index.html`: tracks `vv.resize`/`vv.scroll`, computes
  `innerHeight − vv.height − vv.offsetTop`, sets `--kb-bottom` CSS var,
  toggles `.kb-open` class on the keybar.
- **[shipped] Keyboard-tracking fallback (Mitigation 2).** When the
  parent window blurs (iframe took focus → user about to type), schedule
  a soft `kb-open` after `KB_FALLBACK_DELAY = 250ms` with
  `KB_FALLBACK_HEIGHT = 320px`. If the real `visualViewport.resize`
  fires first, it supersedes (and clears `dataset.kbFallback`). Parent
  `focus` event reverses the fallback. Limited to session-view only.
- **[shipped] Keyboard-tracking Mitigation 1 (iframe bootstrap).**
  `touch-scroll.js` now reports the iframe's own
  `visualViewport.{resize,scroll}` upstream as a `postMessage`
  (`{ type: 'uptelier:kb', open, height }`). The parent listens on
  `window.message` (same-origin filter), clears any `kbFallback` flag,
  and writes `--kb-bottom` directly. Authoritative — supersedes both
  the parent's own vv listener and the blur fallback. The server puts
  `touch-scroll.js` into ttyd's page as it passes it on (`proxyRes` in
  `server.js`). The first version needed `TTYD_CUSTOM_INDEX` and a rebuilt
  `ttyd-touch.html`; nothing reads either of them now.
- **[shipped] focusin fallback (real-device fix, later partially
  superseded).** First real-device pass surfaced: on iOS Safari, the
  first soft-keyboard appearance often doesn't fire
  `visualViewport.resize` in the iframe, so the parent never sees
  `open: true` and the keybar stays hidden. Worse, the iframe sends
  `open: false` messages anyway (vv reports it even while kb is
  actually opening), so any in-flight fallback got clobbered. Layered
  fixes evolved over several iterations:
  1. Added focusin/focusout postMessages from `touch-scroll.js`.
     Treated focusin as "kb about to open." False positive: xterm
     auto-focuses synchronously during init, so this fired before any
     real keyboard.
  2. Tried touch-overlay tap as the trigger. False positive: iOS needs
     a *double* tap to open keyboard; single tap fired the bar too
     early and disrupted the second tap's hit-test.
  3. Switched to keystroke signals only — multiple DOM events
     (`keydown`, `beforeinput`, `input`, `compositionend`) plus xterm's
     `term.onData`, all feeding a single debounced
     `uptelier:keydown` postMessage. Parent applies provisional
     kb-open + 400px floor + `dataset.kbFallback = 'keydown'`. Every
     keystroke re-fires the trigger (self-healing if any one event got
     dropped). The 'open:false' suppression while a fallback is set
     keeps the bar up even when vv keeps lying.
  4. Removed the parent-side `window.blur` fallback entirely — every
     iframe focus blurred the parent, scheduled a fake kb-open with no
     keyboard, caused the "single-tap erratic" complaint.

  **Known limitation (real device, ttyd only):** On iOS Safari, the first ~1–3
  characters can still lag before the bar appears and the prompt
  visibly adjusts. Two reasons it's not fully solvable in JS:
  (a) iOS may deliver the very first soft-keyboard keystrokes only
  via opaque IME events that don't surface on `keydown` / `input` /
  `beforeinput`; (b) once the bar IS applied, the chain iframe-resize
  → xterm fit → WebSocket RESIZE to ttyd → tmux pane redraw →
  WebSocket back → xterm display adds a real ~100–200 ms regardless of
  signal speed. The escape hatch is the "Keep keybar pinned above
  keyboard" toggle in the settings drawer — pins the bar at 320 px
  from session entry, no signal needed.
- **[shipped] Signal layering + scroll-to-bottom hint.** With three
  kb-state signals in play (iframe postMessage, parent vv, blur
  fallback), competing updates were causing transient prompt jitter
  during keyboard transitions. The iframe message handler now sets
  `iframeReporting = true` for a 2s window; the parent vv `update()`
  and blur handler both short-circuit when that flag is set, leaving
  the iframe as the sole authority. Additionally, 120ms after every
  kb-state change, the parent posts `{ type: 'uptelier:scroll-to-bottom' }`
  to the iframe, which calls `window.term.scrollToBottom()`. This snaps
  the TUI prompt back into view after xterm reflows to the new
  terminal-wrapper height.
- **[shipped] Keyboard-tracking Mitigation 3 (manual pin-high toggle).**
  Settings drawer has a "Keyboard tracking" section with a single
  checkbox: "Keep keybar pinned above keyboard." Toggling it sets
  `manualPinHeight` (per-session storage at
  `uptelier:pin-height:<session>`). The value acts as a *floor*
  for `--kb-bottom`: `max(measured, manualPinHeight)`. So if iframe/vv
  report a real keyboard height, that wins; if they report 0 (auto
  detection broken), the 320px floor keeps the bar pinned. Blur
  fallback bails when the pin is active. `refreshKbState()` reapplies
  immediately on toggle so the user sees the bar move.
- **[shipped] Haptic feedback.** `buzz()` helper calls
  `navigator.vibrate(10)` — fires on every keybar pointerdown and on
  FAB/close taps. No-op on iOS Safari (Apple gates `vibrate`). Native
  on Android Chrome.
- **[shipped] Hold-to-repeat tuning.** Initial delay 350ms → 250ms;
  repeat interval still 80ms. Arrowing through long pickers ramps up
  ~30% faster while still avoiding accidental double-tap activation.
- **[shipped] Customizable layout (hide-only).** Settings bottom-sheet
  drawer with checkbox per hideable key, grouped into Primary /
  Navigation / Editing sections. Long-press `×` (700ms, ≤8px movement)
  opens it; tap `×` still collapses the bar as before — the existing
  `pending` dispatch was extended with `kind: 'close'` so the long-press
  pattern is the same as custom-macro delete. Storage:
  `localStorage["uptelier:hidden-keys"]` = array of key IDs (per
  session since; see below). Hidden
  keys get `.key-hidden { display: none !important; }`. Arrows are a
  single grouped toggle ("arrows" hides all four). Modifiers, palette
  toggles (⋯ /), close (×), and the FAB itself are intentionally not
  hideable — they're access points. Reset button restores defaults.
  Reorder of *defaults* not implemented (rare need); reorder of *custom
  macros* is supported via drag-and-drop — see below.
- **[shipped] Drag-and-drop reorder (custom macros).** Extends the same
  long-press gesture used for delete: hold a custom macro for 700ms to
  enter a "picked up" state (extra haptic + outer shadow + opacity); drag
  to reorder; release without dragging to delete (original behavior
  preserved). Reorder is constrained to the custom-macro segment of
  row 4 — defaults and the `+` button can't be dragged or used as drop
  targets. Visual feedback: `transform: translate3d()` on the picked-up
  element follows the finger; an `inset` side-shadow on the sibling
  under the pointer marks the drop position (left half → insert before,
  right half → after). Order persists via the existing per-session
  `uptelier:macros:<session>` storage. Also fixed a latent bug
  uncovered along the way: custom-macro pending struct didn't carry
  `kind: 'macro'`, so tap-to-send silently no-op'd — re-firing now.
- **[shipped] Saved snippet macros.** `POST /api/macro/:s/:i` body
  `{ text }` → `tmux send-keys -l text` (literal mode, no key-name
  interpretation). Length 1..200, rejects most C0 control chars (allows
  `\t`/`\n`). Client: `/` toggle next to `⋯` on row 2; row 4 renders
  `DEFAULT_MACROS` (`/plan`, `/clear`, `/compact`, `/think`, `think hard
  about `). Macros don't auto-submit — user reviews and presses ↵.
  Edit/macros palettes are mutually exclusive (toggling one closes the
  other).
- **[shipped] Custom user macros.** `localStorage` key
  `uptelier:macros` holds an array of `{ label, text }`. Rendered
  after defaults in row 4, with a subtle green tint hinting they're
  user-defined. A `+` button at the row end opens two
  dialogs (label, text) to add. Long-pressing a custom macro for
  700ms asks whether to delete it (pointer-move > 8px cancels, so
  accidental drags don't trigger). Limits: 10 custom macros,
  14-char labels, 200-char text. Validation matches the server
  endpoint's. Row 4 has `flex-wrap` so adding many customs wraps to
  a second line.
- **[shipped] Per-session preferences.** Hidden-keys and macros are
  now persisted per session — localStorage keys are
  `uptelier:hidden-keys:<session>` and `uptelier:macros:<session>`.
  Reads fall back to the legacy global key (so existing customizations
  survive the upgrade); writes always go to the per-session key.
  `openSession()` calls a new `reloadPreferences()` that swaps in the
  new session's hidden-keys + userMacros and re-renders. Drawer hint
  now mentions "settings save **per session** — each hub (claude /
  gemini / copilot) keeps its own layout." No "apply to all" toggle
  in v1 — users re-customize per hub if they want different layouts;
  most just hide things once for the hub they actually use.

## Open Questions

Settled:

- **The fallback when `visualViewport` fails:** (a) first, then no iframe at all.
  (c), the pin, stays as the way out.
- **Always visible?** No. It is a round button until you tap it or the keyboard
  opens, and with a mouse it is only in the **⋮** menu.
- **Swiping:** no scroll mode. A swipe on the terminal scrolls, and what it sends
  depends on the program in front (`nativeScrollStep()` in `public/index.html`).
- **Raw input:** what you type goes to the terminal over its own WebSocket. Only
  the keys of the bar and the macros are requests to the server.

As they were asked:

- **When `visualViewport` fails us, what's the best UX fallback?**
  Observed: FAB stays in the bottom-right corner (hidden behind the
  keyboard) and the TUI stays full-height when the keyboard opens.
  Options: (a) inject a bootstrap into the iframe and `postMessage` its
  viewport up, (b) `focusin` heuristic with a fixed assumed keyboard
  height, (c) manual user toggle. See Phase 4 mitigations.
- Should the key bar be visible *only* when the soft keyboard is open,
  or always? (Always — but slimmer when keyboard is closed.)
- Conflict with the existing touch-overlay swipes for scrolling: do we
  surface a "scroll mode" toggle, or trust users to swipe on the
  terminal body and tap the key bar?
- Do we want a "raw input" mode that bypasses tmux and writes directly
  to the ttyd WebSocket? Lower latency, but reimplements key encoding
  for every terminal. Probably not worth it — tmux is the right layer.

## Non-goals

- Replacing the OS soft keyboard. Not possible from a web app.
- Supporting non-tmux terminals. (No longer so: `UPTELIER_ENGINE=native` runs
  terminals without tmux, and is the default on Windows.)
- Multi-touch chord input (e.g. two-finger tap = Esc). Cute but
  discoverability is awful.
