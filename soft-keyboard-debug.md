# Soft Keyboard / Keybar Desync — Diagnosis & Debug Fixtures

**Status:** closed. The fixes went in in June 2026, and since July the default terminal has no iframe, which was the cause behind most of this. The debug fixtures (§4) are still in the code.
**Area:** mobile soft-keyboard tracking (`public/index.html`, `touch-scroll.js`, `public/style.css`, `server.js`)
**Symptom:** On a phone, opening a session sometimes leaves a large blank rectangle where the soft keyboard should be — the OS keyboard never paints, and/or the keybar is not moved to sit on top of it. State is "finicky": the same tap sequence works sometimes and not others, and it differs across browsers / PWA-vs-tab.

## What was built

Turning the overlay on is in [§4](#4-debug-fixtures). How the key bar behaves for you is in [Mobile keybar](docs/phone.md#mobile-keybar).

- **The cure was structural:** the terminal is part of the page now ([mobile-strategy.md](mobile-strategy.md)). Of the five signals in §2, only the first and the pin are left. The others, and H3 and H5, exist only with `UPTELIER_TERM=ttyd`.
- **What became of the causes in §3:**

| | Fix, in `public/index.html` |
|---|---|
| H1 | Option B of §6: `resizes-content` stayed, and the handler also looks at how much `innerHeight` shrank while the terminal has the focus |
| H2 | `focusNativeTerminal()` on a tap in the terminal and after a key of the bar |
| H3 | `armFallbackWatch()` takes the 400 px floor away once `kbProvablyClosed()` says the keyboard is gone |
| H4 | the pin clears itself when the keyboard closes, and a badge on the bar shows it (#81) |
| H5 | the 2 s hold is still there, but no longer applies when the keyboard is provably closed |
| H6 | `runKeyboardFenceTests` in `scripts/e2e.js` checks a tab and the installed app, for the default terminal |

- **Not done:** the rewrite of the viewport line in `touch-scroll.js` was not removed. Whether the readings of §7 were ever collected is not recorded here.

---

## 1. Scope

This document is **diagnostic**, not a patch. The keyboard-tracking system already has four layered signals and several mitigations (see §3); the failures left are *desync* failures between those layers, which are hard to reason about statically. The goal here is to:

1. Pin down the exact failure modes from the screenshots.
2. Lay out the signal-flow model so we can say *which layer* is lying.
3. Give a set of **copy-paste debug fixtures** (a live HUD + an iframe echo channel + an event log) that make the lying layer visible on a real phone over the tunnel.
4. Provide a decision matrix mapping what you see in the HUD → root cause → candidate fix.

### Out of scope
- Desktop keyboards (the bug is touch-only).
- The terminal-open profiler (`otRender`) — already exists and is orthogonal; we *reuse its `debugEnabled` gate*.
- Rewriting the signal system. Fix proposals in §6 are deliberately minimal and gated behind the diagnosis.

### Observed failure instances (from screenshots)
| # | Context | What's visible | What it implies |
|---|---------|----------------|-----------------|
| A | `claude-hub:0` ("Seasoning"), in-app/PWA | Keybar floats mid-screen with `auto mode on` + green status line above it; **large blank area below the keybar, no keyboard** | Keybar got pinned UP (`--kb-bottom` non-zero) but the OS keyboard is absent → a *provisional/stale* kb-open fired without a real keyboard, OR the keyboard dismissed while the pin stuck. |
| B | `staging-hub`, Safari tab, `?debug` on (profiler overlay shown) | Keybar at the very bottom, blank space below it | Keybar treated as *closed* (`bottom:0`) but layout still reserved space → inset/viewport mismatch. |
| C | `staging-hub`, different browser, rotation/size badge `45x8` | Keybar at bottom, large dead zone | Same family as B in a second engine — points to an engine-independent layout cause, not a single-browser quirk. |

The two shapes — **(A) pinned-but-no-keyboard** and **(B/C) keyboard-expected-but-no-pin** — are the *same desync seen from both ends*. The fixtures below are designed to tell them apart in the moment.

---

## 2. How the system is supposed to work (signal model)

This is the model of the ttyd path (`UPTELIER_TERM=ttyd`).

There are **two documents**: the parent dashboard (`public/index.html`) and the ttyd page inside the `#terminal-frame` iframe, into which `server.js` injects `touch-scroll.js` + `terminal-theme.js` before `</body>`.

The keybar lives in the **parent**. Its position is driven entirely by two CSS custom properties and two classes:

```
.keybar.expanded            -> full-width bar pinned to viewport bottom (bottom: 0)
.keybar.expanded.kb-open    -> bottom: var(--kb-bottom)   (sit on top of keyboard)
--kb-bottom                  -> px height of the keyboard gap
--terminal-bottom-inset      -> how much to shrink the terminal-wrapper so the
                                prompt isn't hidden behind the bar/keyboard
```

`--terminal-bottom-inset` is recomputed by a `MutationObserver`/`ResizeObserver` pair (`setupTerminalInset`) whenever the keybar's `class`/`style` or row height changes.

Five signals can write `--kb-bottom` + `kb-open`, in rough order of authority:

1. **Parent `visualViewport`** (the IIFE at the `visualViewport: detect soft keyboard` comment). Computes `gap = window.innerHeight - vv.height - vv.offsetTop`; `kbOpen = gap > 100`. Unreliable on iOS Safari when focus is **inside** the iframe (parent vv may not fire).
2. **Iframe `visualViewport`**, reported up via `postMessage({type:'uptelier:kb', open, height})` from `touch-scroll.js`. When fresh it sets `iframeReporting=true` for 2s and is treated as authoritative *except* it's cross-checked against parent vv on `open:false`.
3. **Keystroke** (`uptelier:keydown`) from `touch-scroll.js` — hooked off `keydown/beforeinput/input/compositionend` (capture) **and** `term.onData`. This is the only iOS signal that *correlates with the keyboard actually being up* (tap and focus both fire before/without the keyboard). Calls `triggerProvisionalKbOpen('keydown')`.
4. **Provisional fallback floor** `KB_FALLBACK_HEIGHT = 400`. When a keystroke/tap signal fires but parent vv hasn't caught up (`liveGap <= 100`), the bar is pinned at 400px and tagged `keybar.dataset.kbFallback`. Cleared by `clearProvisionalKbOpen()` on iframe `focusout` (100ms grace) — *only if no real signal upgraded it first* (`hasObservedRealKbSignal`).
5. **Manual pin** (`manualPinHeight`, default 320, per-session localStorage `uptelier:pin-height:<session>`). Acts as a `max()` floor — the user's escape hatch from the Keyboard-tracking settings drawer.

### Key invariant the system is trying to maintain
> `kb-open` ⇔ a real OS keyboard is on screen, and `--kb-bottom` ≈ its height.

Every failure in this doc is a **violation of that invariant**: either `kb-open` is set with no keyboard (shape A), or a keyboard exists / is expected but `kb-open` is unset or `--kb-bottom` is wrong (shape B/C).

---

## 3. Root-cause hypotheses (ranked)

As they were in June 2026, before the fixes; quoted code and line numbers are from then.

Each hypothesis lists how to **confirm or rule it out** with the §4 fixtures.

### H1 — `interactive-widget` / `resizes-content` blinds the gap math  ⭐ prime suspect **on Chromium only**
> **Engine caveat (read first).** This mechanism fires **only on engines that honor `interactive-widget`** — i.e. Chromium (Android Chrome, in-app Chrome webviews). **iOS Safari ignores the property entirely** and behaves `resizes-visual`-style (layout viewport stays full height, visual viewport shrinks), so on iOS the gap math is correct by construction and H1 does **not** apply. Screenshots **A (PWA)** and **B (Safari tab)** are WebKit/iOS, so H1 is *unlikely* to be their cause — look to H2–H5 there. H1 is the prime suspect specifically for **C (the third/Chromium browser)** and any Android shell. Confirm the engine from the HUD `shell`/UA line before trusting this row.

`public/index.html` line 5 declares:
```html
<meta name="viewport" content="... viewport-fit=cover, interactive-widget=resizes-content">
```
…but `touch-scroll.js` (`fixViewport` block) **rewrites the iframe's viewport meta** to:
```js
vp.content = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no';
```
— with **no `interactive-widget` clause**, so the iframe falls back to the engine default (`resizes-visual` on Chromium; iOS Safari ignores the property entirely and has its own behavior).

Why this matters: all the gap math (`window.innerHeight - vv.height - vv.offsetTop`) is written for **`resizes-visual`** semantics — layout viewport stays full height, visual viewport shrinks, so the difference *is* the keyboard height. Under **`resizes-content`**, the browser shrinks the layout viewport (and `window.innerHeight`) to fit above the keyboard, so `innerHeight - vv.height ≈ 0` and **`kbOpen = gap > 100` is never true** — the keyboard is never "detected," the keybar is never pinned, and the freshly-shrunk page leaves a blank band (shape B/C).

Two extra wrinkles:
- **Viewport metas inside iframes are ignored by browsers** — only the top-level document's viewport governs the visual viewport. So `touch-scroll.js` setting the iframe meta is effectively a no-op for *sizing*, and the **parent's** `resizes-content` governs both documents. **Caution:** this cuts *against* the `parentGap` vs `iframeGap` divergence test — if both documents are driven by the same parent viewport semantics, both gaps tend to move *together*, so the divergence may **not** appear even when H1 is the true cause. Treat a divergence as corroboration, not proof; the reliable discriminator is the `innerH`-shrink test below.
- `resizes-content` + a `position:fixed; height:100%` body (set by `touch-scroll.js`) can produce the "pinned but blank" look (shape A): the fixed body doesn't reflow, so the keyboard's reserved band shows through as dead space.

**Confirm (primary, engine-honest test):** under `resizes-content` the engine shrinks `window.innerHeight` itself when the keyboard opens. The HUD's middle-of-top-line `dH=` field is `baselineInnerH − innerHeight` (baseline = the largest `innerHeight` seen, i.e. keyboard-closed). **`dH` jumping to ≈ keyboard height (>150) while `parentGap` stays ≈ 0** *is* H1 — the layout shrank instead of the visual viewport, so the gap math is blind. On iOS (`resizes-visual`) `dH` stays ≈ 0 and `parentGap` tracks the keyboard instead.

**Confirm (corroborating):** `parentGap ≈ 0` while a keyboard is clearly visible; optionally `parentGap` and `iframeGap` disagree for the same moment (weak signal — see the wrinkle above).

### H2 — Keyboard never opens because focus isn't in the xterm helper textarea
iOS only raises the soft keyboard for a focused editable element **as a direct result of a user gesture**. The xterm input sink is `.xterm-helper-textarea`. Re-entering a session, tapping a keybar button, returning from background, or a re-render can leave focus on `document.body` (or the button). Then: no keystrokes → the *only* thing that could pin the bar is a stale fallback (→ shape A), and the keyboard simply isn't there.

**Confirm:** HUD `activeEl` is **not** `textarea.xterm-helper-textarea` at the moment the bar is wrong; tapping into the terminal body (not a button) fixes it.

### H3 — Sticky / stale provisional fallback (`kbFallback` never cleared)
`triggerProvisionalKbOpen` pins at 400px and sets `keybar.dataset.kbFallback`. The cleanup path is: an iframe `uptelier:blur` (focusout) schedules `clearProvisionalKbOpen()` after a 100ms grace; `clearProvisionalKbOpen` then **only actually collapses the bar when `manualPinHeight === 0`** (index.html:3113 — the guard is the manual pin, *not* `hasObservedRealKbSignal`, which despite the comments gates only the 400px floor inside `triggerProvisionalKbOpen`, never the clear). Two ways it sticks → shape A: (a) the `uptelier:blur` message never arrives (iframe focus model differs per engine), so the timer never fires; or (b) it fires but `manualPinHeight > 0`, so the clear is a no-op. Note case (b) makes H3 and **H4 the same failure** — a non-zero pin both forces the open state *and* blocks the fallback clear; if `pin > 0`, diagnose as H4. This is the same class of bug as the *removed* `window.blur` fallback noted in the code comments.

**Confirm:** HUD shows `kbFallback = keydown|tap|focus` persisting for seconds with `parentGap ≈ 0` and no keystrokes; `lastMsg` is old.

### H4 — Manual pin floor masquerading as a keyboard
`manualPinHeight` (default 320) is a `max()` floor that forces `kb-open` + `--kb-bottom ≥ 320` *regardless of any real keyboard* (`refreshKbState`: `if (baseGap > 100 || manualPinHeight > 0)`). If a per-session pin was set (intentionally or via the legacy global key) and then the keyboard is dismissed, the bar stays floated over a 320px blank band — a textbook shape A. Per-session storage (`uptelier:pin-height:<session>`) makes this easy to set on one hub and forget.

**Confirm:** HUD `manualPin` > 0 while `parentGap ≈ 0` and no keystrokes.

### H5 — `iframeReporting` latch hiding the truth for 2s
A single `uptelier:kb` message latches `iframeReporting=true` for 2000ms, during which the parent vv handler **early-returns on `!kbOpen`** (`if (iframeReporting && !kbOpen) return;`). If the iframe's last word was `open:true` (stale) and the keyboard then closes, the parent can be blocked from collapsing for up to 2s — and if the iframe goes silent (no more vv events), the latch's own expiry is the only recovery. Visible as a lag/stick, especially on fast open→type→dismiss sequences.

**Confirm:** HUD `iframeReporting=true` with `lastMsg(uptelier:kb)` older than ~500ms and `parentGap` having since dropped to ~0 while `kb-open` is still set.

### H6 — PWA-standalone vs Safari-tab vs in-app-webview divergence
The three screenshots are three shells (in-app/PWA, Safari tab, a third browser). `visualViewport`, `env(safe-area-inset-*)`, and `interactive-widget` support differ across these. A fix that assumes Safari-tab behavior can regress the PWA. This is a *cross-cutting modifier* on H1–H5, not an independent cause.

**Confirm:** capture the HUD `shell` line (display-mode + UA hints) alongside each failure; compare which hypotheses fire in which shell.

---

## 4. Debug fixtures

Three fixtures, **now wired into the code** (not paste-in proposals). All are gated so they cost nothing in production — same pattern as the terminal-open profiler. The code blocks below document what was added; the §5 matrix and §7 protocol are what you run.

**Gating — note the asymmetry:**
- **Fixtures 1 & 3 (parent HUD + snapshot)** are gated by the parent's `debugEnabled` flag — enabled by `?debug=1`, `localStorage 'uptelier:debug'='1'`, **or** `UPTELIER_DEBUG=1` on the server.
- **Fixture 2 (iframe viewport echo)** runs inside the ttyd iframe, which has no `debugEnabled`. It is gated by `window.__hbDebug`, a flag `server.js` injects ahead of `touch-scroll.js` from the server-side `DEBUG` (`UPTELIER_DEBUG`). **Consequence:** `?debug=1`/localStorage light up the HUD but leave `iframeGap=-` (no echo). To get the `iframeGap` line you must set **`UPTELIER_DEBUG=1` on the server** — which is the staging path anyway. The HUD works fine without it; the primary H1 test (`dH`) doesn't need the iframe echo at all.

> **Turn off:** tap the × on the overlay. If the server sets `UPTELIER_DEBUG=1`, it comes back with the next load.
>
> **Enable on a phone:** for the full HUD including `iframeGap`, set `UPTELIER_DEBUG=1` on staging (see the deploy-staging skill) and open the dashboard there. For a quick HUD-only check against any origin, append `?debug=1` to the URL or run `localStorage.setItem('uptelier:debug','1')` once in a desktop devtools session against the same origin. The keybar HUD appears top-left; the profiler overlay you already use stays top-right.

### Fixture 1 — Keybar state HUD (parent)

The sketch below is the first version. Since then the overlay has got a ×, can also be turned on by the server's answer (`mountKeybarHud()`), and its `class` line shows `expanded`, `kb-open` and `more`.

A 5-line live overlay that prints every variable that decides keybar position, sampled on a 4 Hz timer **and** on every relevant event. This is the single most useful artifact: it shows the invariant breaking in real time.

**As built:** added to the inline `<script>` in `public/index.html`, immediately after the `setupTerminalInset()` IIFE and before `// Start` (it references `keybar`, `manualPinHeight`, `iframeReporting`, `hasObservedRealKbSignal`, `currentSession`, all in scope there). Two differences from the original sketch:
- Adds a self-calibrating `baselineInnerH` (running max of `window.innerHeight`) and a **`dH=` field** on the top line — the `resizes-content` discriminator (§3 H1). No session hook needed; the baseline calibrates from the keyboard-closed layout automatically.
- The overlay is `pointer-events:auto` and sized `width:max-content` (not `62vw`) so a tap on the HUD box copies state (Fixture 3) without swallowing taps across the rest of the top-left UI.

```js
(function keybarHud() {
  if (!debugEnabled) return;
  window.__kbIframe = window.__kbIframe || { gap: null, innerH: null, vvH: null, active: '', at: 0 };

  // Self-calibrating keyboard-closed baseline: largest innerHeight seen.
  let baselineInnerH = window.innerHeight;

  const log = [];
  function note(tag) {
    log.push(`${(performance.now() / 1000).toFixed(1)} ${tag}`);
    while (log.length > 8) log.shift();
  }
  window.__kbNote = note;

  function shellInfo() {
    const standalone = window.matchMedia('(display-mode: standalone)').matches
      || window.navigator.standalone === true;
    return standalone ? 'PWA' : 'tab';
  }

  let el;
  function render() {
    if (window.innerHeight > baselineInnerH) baselineInnerH = window.innerHeight;
    if (!el) {
      el = document.createElement('div');
      el.id = 'kb-hud';
      el.style.cssText = [
        'position:fixed', 'top:0', 'left:0', 'z-index:99999',
        'font:10px/1.35 ui-monospace,Menlo,monospace', 'white-space:pre',
        'color:#0f0', 'background:rgba(0,0,0,.82)', 'padding:4px 6px',
        'pointer-events:auto', 'width:max-content', 'max-width:80vw',
        'border-bottom-right-radius:6px',
      ].join(';');
      el.addEventListener('click', snapshotKbState);
      document.body.appendChild(el);
    }
    const vv = window.visualViewport;
    const parentGap = vv ? Math.round(window.innerHeight - vv.height - vv.offsetTop) : -1;
    const dH = baselineInnerH - window.innerHeight; // resizes-content shrink (H1)
    const kbBottom = Math.round(parseFloat(
      getComputedStyle(keybar).getPropertyValue('--kb-bottom')) || 0);
    const inset = Math.round(parseFloat(
      getComputedStyle(document.documentElement)
        .getPropertyValue('--terminal-bottom-inset')) || 0);
    const cls = ['expanded', 'kb-open', 'show-edit', 'show-macros']
      .filter((c) => keybar.classList.contains(c)).join('.') || '(collapsed)';
    const ae = document.activeElement;
    const aeDesc = ae
      ? `${ae.tagName.toLowerCase()}${ae.className ? '.' + String(ae.className).split(' ')[0] : ''}`
      : 'none';
    const ifr = window.__kbIframe;
    const ifrAge = ifr.at ? Math.round(performance.now() - ifr.at) : '∞';

    el.textContent =
      `KB ${shellInfo()}  innerH=${window.innerHeight}/${baselineInnerH} dH=${dH} vvH=${vv ? Math.round(vv.height) : '-'} off=${vv ? Math.round(vv.offsetTop) : '-'}\n` +
      `parentGap=${parentGap}  iframeGap=${ifr.gap == null ? '-' : ifr.gap}(${ifrAge}ms) kbBottom=${kbBottom} inset=${inset}\n` +
      `class=${cls}  fallback=${keybar.dataset.kbFallback || '-'} ifrReport=${iframeReporting ? 1 : 0} realSig=${hasObservedRealKbSignal ? 1 : 0} pin=${manualPinHeight}\n` +
      `activeEl=${aeDesc}  sess=${currentSession ?? '-'}\n` +
      `log: ${log.join(' | ')}`;
  }

  setInterval(render, 250);
  const vv = window.visualViewport;
  if (vv) { vv.addEventListener('resize', () => { note('vv.resize'); render(); });
            vv.addEventListener('scroll', () => { note('vv.scroll'); render(); }); }
  window.addEventListener('focusin',  () => note('p.focusin'));
  window.addEventListener('focusout', () => note('p.focusout'));
  render();
})();
```

The **event log** also captures postMessage signals, via one line at the top of the `message` handler in `index.html`, right after `const data = e.data; if (!data) return;`:

```js
  if (window.__kbNote && typeof data.type === 'string' && data.type.startsWith('uptelier:'))
    window.__kbNote(data.type.replace('uptelier:', '') + (('open' in data) ? `(${data.open ? 'O' : 'x'}${Math.round(data.height||0)})` : ''));
```

### Fixture 2 — Iframe viewport echo (ttyd side)

The parent can't see the iframe's `visualViewport` numbers — only the boolean-ish `uptelier:kb` summary. To compare the two documents' views of the *same* keyboard (corroborates **H1** and **H5**), the iframe echoes its raw numbers + its own `activeElement`.

**As built — gating:** `touch-scroll.js` has no `debugEnabled`, so the echo is gated by `window.__hbDebug`, which `server.js` injects ahead of the script from the server-side `DEBUG` (`UPTELIER_DEBUG`). It is therefore only live when **`UPTELIER_DEBUG=1` is set on the server** (the staging path) — `?debug=1`/localStorage do *not* turn it on. Added inside `reportKbState()`'s `send()`, after the existing `uptelier:kb` post:

```js
  // server.js: const DEBUG_FLAG_SCRIPT = `<script>window.__hbDebug=${DEBUG...};</script>`
  //            injected ahead of touch-scroll.js.
  if (window.__hbDebug) {
    var ae = document.activeElement;
    window.parent.postMessage({
      type: 'uptelier:kbdebug',
      gap: Math.round(gap),
      innerH: window.innerHeight,
      vvH: Math.round(vv.height),
      offTop: Math.round(vv.offsetTop),
      active: ae ? (ae.tagName.toLowerCase() +
        (ae.className ? '.' + String(ae.className).split(' ')[0] : '')) : 'none',
    }, '*');
  }
```

The stash branch in `index.html`'s `message` handler **must sit before the `if (data.type !== 'uptelier:kb') return;` line** (it's placed right after the `uptelier:keydown` block) or it's dead code:

```js
  if (data.type === 'uptelier:kbdebug') {
    window.__kbIframe = {
      gap: data.gap, innerH: data.innerH, vvH: data.vvH,
      active: data.active, at: performance.now(),
    };
    return;
  }
```

The HUD's `iframeGap=` vs `parentGap=` line is **corroborating only** for H1, not the decisive test — both documents are governed by the parent's viewport semantics, so the gaps often agree even when H1 holds (§3 wrinkle). The decisive test is the `dH` field from Fixture 1.

### Fixture 3 — One-tap state snapshot (for bug reports over the tunnel)

Typing numbers off a phone screen is error-prone. This copies the full HUD state to the clipboard so a failure can be pasted into an issue verbatim.

**As built:** the trigger is a **tap on the HUD overlay** (Fixture 1 wires `el.addEventListener('click', snapshotKbState)`) — *not* the keybar `×` long-press, which already opens the settings drawer (`openSettingsDrawer()` at `LONG_PRESS_MS`). The clipboard API requires a **secure context (HTTPS)**; on plain `http` `navigator.clipboard` is `undefined`, so the snapshot falls back to `console.log('[kbsnap]', …)` and a "KB state in console" toast. Staging is HTTPS, so the clipboard path works there.

```js
// In index.html, debug-only. Called from a tap on the HUD overlay (Fixture 1).
function snapshotKbState() {
  if (!debugEnabled) return;
  const vv = window.visualViewport;
  const snap = {
    t: new Date().toISOString(),
    ua: navigator.userAgent,
    shell: (window.matchMedia('(display-mode: standalone)').matches ? 'PWA' : 'tab'),
    innerH: window.innerHeight,
    vv: vv ? { h: Math.round(vv.height), off: Math.round(vv.offsetTop) } : null,
    parentGap: vv ? Math.round(window.innerHeight - vv.height - vv.offsetTop) : null,
    iframe: window.__kbIframe || null,
    kbBottom: getComputedStyle(keybar).getPropertyValue('--kb-bottom').trim(),
    inset: getComputedStyle(document.documentElement).getPropertyValue('--terminal-bottom-inset').trim(),
    classes: keybar.className,
    fallback: keybar.dataset.kbFallback || null,
    iframeReporting, hasObservedRealKbSignal, manualPinHeight,
    activeEl: document.activeElement
      ? document.activeElement.tagName + '.' + (document.activeElement.className || '')
      : null,
    session: currentSession,
  };
  const text = JSON.stringify(snap, null, 2);
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showToast('KB state copied', { type: 'info' }),
      () => { console.log('[kbsnap]', text); showToast('KB state in console', { type: 'info' }); },
    );
  } else {
    console.log('[kbsnap]', text);
    showToast('KB state in console', { type: 'info' });
  }
}
```

---

## 5. Decision matrix — read the HUD, name the cause

With the default terminal `iframeGap` and `fallback` stay `-`, and on Android a `dH` above 150 is normal: the bar is right at the bottom then.

Reproduce the bug, glance at the HUD (or copy a snapshot), and match the row. "keyboard?" = is an OS keyboard physically visible on screen.

`fallback` is only ever `-` or `keydown` in the current code (`triggerProvisionalKbOpen` is called from exactly one site, `('keydown')`); there is no `tap`/`focus` kind despite the default argument.

| keyboard? | dH | parentGap | iframeGap | fallback | pin | activeEl | ⇒ Root cause |
|:--------:|:--:|:---------:|:---------:|:--------:|:---:|----------|--------------|
| **no** | ~0 | ~0 | ~0 | `keydown` | 0 | not textarea | **H3** sticky fallback — bar pinned at 400 with no kb. Fix: tighten `clearProvisionalKbOpen`. |
| **no** | ~0 | ~0 | ~0 | `keydown` or `-` | **>0** | anything | **H4** manual pin floor (also blocks the H3 clear). Fix: surface/auto-clear the per-session pin. |
| **yes** | **>150** | **~0** | any | any | 0 | textarea | **H1** `resizes-content` (Chromium only) — layout shrank, parent vv blind to kb. Fix: align `interactive-widget`. Confirm engine via `shell`/UA. |
| **no** | ~0 | ~0 | ~0 | `-` | 0 | **body/button** | **H2** focus lost — keyboard never raised. Fix: refocus `.xterm-helper-textarea` on session-enter & after key taps. |
| **no** | ~0 | ~0 | ~0 | `-` | 0 | textarea | **H2** focus OK but no gesture raised kb (iOS needs a *direct* tap in the field). Tap terminal body to confirm. |
| **stuck-open** | ~0 | dropped to ~0 | last said open | `-` | 0 | textarea | **H5** `iframeReporting` latch holding `kb-open` ~2s after dismiss. Fix: shorten latch / honor parent collapse. |
| varies by shell | — | — | — | — | — | — | **H6** — log `shell` and compare; pick the failing shell and re-run the matrix within it. |

The decisive H1 cell is **`dH` (bold)**: if `window.innerHeight` itself shrinks (`dH > 150`) while `parentGap` stays ≈ 0 for one physical keyboard, the layout viewport collapsed under `resizes-content` and the gap math is blind — H1 confirmed. Confirm the engine is Chromium first (`shell`/UA); on iOS `dH` should stay ≈ 0. The older `parentGap` vs `iframeGap` divergence is corroboration only, not proof — both gaps are driven by the parent's viewport semantics (§3 wrinkle), so they often move together even when H1 holds.

---

## 6. Candidate fixes (gated behind the diagnosis above — don't apply blind)

The proposals as written. Which of them were taken is in [What was built](#what-was-built).

Ordered to apply **after** the matrix names a cause. Each is small and reversible.

1. **H1 — unify viewport semantics.** Decide on one model and make both documents agree.
   - *Option A (recommended):* drop the viewport-meta rewrite from `touch-scroll.js` entirely (iframe metas are ignored anyway), and on the **parent** switch to `interactive-widget=resizes-visual` so the gap math (`innerHeight - vv.height`) is correct by construction. This is *consistent with the existing `--terminal-bottom-inset` machinery* — that inset exists precisely to reserve space when the layout viewport does **not** shrink on its own, which is exactly the `resizes-visual` regime — so the move plays to code that's already there rather than against it. Mainly affects Chromium (iOS already behaves this way); re-test the keybar-bottom inset in PWA + tab on both engines.
   - *Option B:* keep `resizes-content` and **rewrite the detection** to not depend on the visual-viewport delta — under `resizes-content` you instead track `window.innerHeight` shrink vs a captured baseline, or use the `env(keyboard-inset-*)` variables. More invasive.
   - Either way, add a regression assert in `scripts/e2e.js` that fakes a keyboard and checks `kb-open` ⇔ pinned.

2. **H2 — make focus deterministic.** On session enter (end of `openSession`) and after every keybar key tap, re-focus the xterm helper textarea inside the iframe via a `postMessage` the iframe answers by calling `term.focus()` / `.xterm-helper-textarea.focus()`. Note iOS will only *raise* the keyboard if the focus call is inside the user-gesture task — so the keybar's own pointer handler is the right place.

3. **H3 — bound the fallback.** Give `triggerProvisionalKbOpen` a self-expiring timer (e.g. 1.2s) that calls `clearProvisionalKbOpen()` unless a real signal (`hasObservedRealKbSignal`) upgraded it — mirrors how `iframeReportingTimer` already self-clears. This prevents the "pinned forever" band when the focusout message is dropped.

4. **H4 — de-foot-gun the manual pin.** Show the active pin height in the HUD (already done) and in the settings drawer; auto-clear it on a real `open:false` from vv, or scope it so it can't outlive the session it was set in.

5. **H5 — loosen the latch.** Drop `iframeReportingTimer` from 2000ms to ~600ms, and in the parent vv handler allow a `parentGap` that has been ~0 for >1 frame to collapse even while `iframeReporting` is set (the cross-check already exists for the inverse case).

6. **H6 — shell-matrix the e2e.** Run `scripts/e2e.js` keyboard assertions in both standalone and tab display-modes if the harness allows faking `display-mode`.

---

## 7. Reproduction protocol

To gather a clean dataset rather than chasing it live:

1. Enable debug (`?debug=1`) on the phone; confirm the HUD is top-left.
2. For **each** shell you support (Safari tab, installed PWA, any in-app browser), run this sequence and tap the HUD to snapshot at each ❖:
   1. Open a session ❖
   2. Single-tap the terminal body ❖
   3. Type one character ❖
   4. Tap a keybar key (e.g. `Esc`) ❖
   5. Dismiss keyboard (tap outside / swipe) ❖
   6. Re-tap terminal ❖
3. Paste the snapshots into the issue, labeled by shell + step.
4. Run each snapshot through §5. The cause is usually consistent **within** a shell even when it differs **across** shells — that pattern itself is the H6 signal.

### Fastest triage if you only do one thing
Open a session, tap into the terminal, **type one key**, and read the HUD's **top line**. If a keyboard is visible but `dH` jumped (>150) while `parentGap` stayed ≈ 0 → **H1** on a Chromium engine (check `shell`/UA); fix the viewport semantics. If `parentGap` tracks the keyboard and `dH` stays ≈ 0, you're on iOS/`resizes-visual` and H1 is ruled out — drop to the matrix for H2–H5. That single read resolves the most likely cause.

