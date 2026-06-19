# Soft Keyboard / Keybar Desync — Diagnosis & Debug Fixtures

**Status:** investigation scoping doc
**Area:** mobile soft-keyboard tracking (`public/index.html`, `touch-scroll.js`, `public/style.css`, `server.js`)
**Symptom:** On a phone, opening a session sometimes leaves a large blank rectangle where the soft keyboard should be — the OS keyboard never paints, and/or the keybar is not moved to sit on top of it. State is "finicky": the same tap sequence works sometimes and not others, and it differs across browsers / PWA-vs-tab.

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
2. **Iframe `visualViewport`**, reported up via `postMessage({type:'hearthbay:kb', open, height})` from `touch-scroll.js`. When fresh it sets `iframeReporting=true` for 2s and is treated as authoritative *except* it's cross-checked against parent vv on `open:false`.
3. **Keystroke** (`hearthbay:keydown`) from `touch-scroll.js` — hooked off `keydown/beforeinput/input/compositionend` (capture) **and** `term.onData`. This is the only iOS signal that *correlates with the keyboard actually being up* (tap and focus both fire before/without the keyboard). Calls `triggerProvisionalKbOpen('keydown')`.
4. **Provisional fallback floor** `KB_FALLBACK_HEIGHT = 400`. When a keystroke/tap signal fires but parent vv hasn't caught up (`liveGap <= 100`), the bar is pinned at 400px and tagged `keybar.dataset.kbFallback`. Cleared by `clearProvisionalKbOpen()` on iframe `focusout` (100ms grace) — *only if no real signal upgraded it first* (`hasObservedRealKbSignal`).
5. **Manual pin** (`manualPinHeight`, default 320, per-session localStorage `hearthbay:pin-height:<session>`). Acts as a `max()` floor — the user's escape hatch from the Keyboard-tracking settings drawer.

### Key invariant the system is trying to maintain
> `kb-open` ⇔ a real OS keyboard is on screen, and `--kb-bottom` ≈ its height.

Every failure in this doc is a **violation of that invariant**: either `kb-open` is set with no keyboard (shape A), or a keyboard exists / is expected but `kb-open` is unset or `--kb-bottom` is wrong (shape B/C).

---

## 3. Root-cause hypotheses (ranked)

Each hypothesis lists how to **confirm or rule it out** with the §4 fixtures.

### H1 — `interactive-widget` mismatch between parent and iframe  ⭐ prime suspect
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
- **Viewport metas inside iframes are ignored by browsers** — only the top-level document's viewport governs the visual viewport. So `touch-scroll.js` setting the iframe meta is effectively a no-op for *sizing*, but the **parent's** `resizes-content` still governs both. The net effect is: the parent and the iframe's `visualViewport` objects can report **different gap numbers for the same physical keyboard**, which is exactly the cross-check confusion in the `hearthbay:kb` handler ("iframe says closed, parent says open" and vice-versa).
- `resizes-content` + a `position:fixed; height:100%` body (set by `touch-scroll.js`) can produce the "pinned but blank" look (shape A): the fixed body doesn't reflow, so the keyboard's reserved band shows through as dead space.

**Confirm:** HUD shows `iframe-mode` ≠ `parent-mode`, or `parentGap ≈ 0` while a keyboard is clearly visible, or `parentGap` and `iframeGap` disagree by >100 for the same moment.

### H2 — Keyboard never opens because focus isn't in the xterm helper textarea
iOS only raises the soft keyboard for a focused editable element **as a direct result of a user gesture**. The xterm input sink is `.xterm-helper-textarea`. Re-entering a session, tapping a keybar button, returning from background, or a re-render can leave focus on `document.body` (or the button). Then: no keystrokes → the *only* thing that could pin the bar is a stale fallback (→ shape A), and the keyboard simply isn't there.

**Confirm:** HUD `activeEl` is **not** `textarea.xterm-helper-textarea` at the moment the bar is wrong; tapping into the terminal body (not a button) fixes it.

### H3 — Sticky / stale provisional fallback (`kbFallback` never cleared)
`triggerProvisionalKbOpen` pins at 400px and sets `keybar.dataset.kbFallback`. It's only cleared by `clearProvisionalKbOpen()` on an iframe `hearthbay:blur` (focusout) with a 100ms grace — **and** only if `manualPinHeight===0`. If the focusout message never arrives (iframe focus model differs per engine), or a manual pin is set, the 400px band sticks with no keyboard underneath it → shape A. This is the same class of bug as the *removed* `window.blur` fallback noted in the code comments.

**Confirm:** HUD shows `kbFallback = keydown|tap|focus` persisting for seconds with `parentGap ≈ 0` and no keystrokes; `lastMsg` is old.

### H4 — Manual pin floor masquerading as a keyboard
`manualPinHeight` (default 320) is a `max()` floor that forces `kb-open` + `--kb-bottom ≥ 320` *regardless of any real keyboard* (`refreshKbState`: `if (baseGap > 100 || manualPinHeight > 0)`). If a per-session pin was set (intentionally or via the legacy global key) and then the keyboard is dismissed, the bar stays floated over a 320px blank band — a textbook shape A. Per-session storage (`hearthbay:pin-height:<session>`) makes this easy to set on one hub and forget.

**Confirm:** HUD `manualPin` > 0 while `parentGap ≈ 0` and no keystrokes.

### H5 — `iframeReporting` latch hiding the truth for 2s
A single `hearthbay:kb` message latches `iframeReporting=true` for 2000ms, during which the parent vv handler **early-returns on `!kbOpen`** (`if (iframeReporting && !kbOpen) return;`). If the iframe's last word was `open:true` (stale) and the keyboard then closes, the parent can be blocked from collapsing for up to 2s — and if the iframe goes silent (no more vv events), the latch's own expiry is the only recovery. Visible as a lag/stick, especially on fast open→type→dismiss sequences.

**Confirm:** HUD `iframeReporting=true` with `lastMsg(hearthbay:kb)` older than ~500ms and `parentGap` having since dropped to ~0 while `kb-open` is still set.

### H6 — PWA-standalone vs Safari-tab vs in-app-webview divergence
The three screenshots are three shells (in-app/PWA, Safari tab, a third browser). `visualViewport`, `env(safe-area-inset-*)`, and `interactive-widget` support differ across these. A fix that assumes Safari-tab behavior can regress the PWA. This is a *cross-cutting modifier* on H1–H5, not an independent cause.

**Confirm:** capture the HUD `shell` line (display-mode + UA hints) alongside each failure; compare which hypotheses fire in which shell.

---

## 4. Debug fixtures

Three drop-in fixtures. All are **gated behind the existing `debugEnabled` flag** (`?debug=1`, `localStorage 'hearthbay:debug'='1'`, or `HEARTHBAY_DEBUG=1` on the server), so they cost nothing in production — same pattern as the terminal-open profiler.

> **Enable on a phone:** open the dashboard with `?debug=1` appended to the URL, or run `localStorage.setItem('hearthbay:debug','1')` once in a desktop devtools session against the same origin, or set `HEARTHBAY_DEBUG=1` on staging. The keybar HUD then appears top-left; the profiler overlay you already use stays top-right.

### Fixture 1 — Keybar state HUD (parent)

A 4-line live overlay that prints every variable that decides keybar position, sampled on a 4 Hz timer **and** on every relevant event. This is the single most useful artifact: it shows the invariant breaking in real time.

Paste near the bottom of the inline `<script>` in `public/index.html`, **after** `setupTerminalInset()` runs (it references `keybar`, `manualPinHeight`, `iframeReporting`, `hasObservedRealKbSignal`, `currentSession`, all already in scope):

```js
// ── Keybar state HUD (debug only) ───────────────────────────────────────────
// Live mirror of every signal that positions the keybar, so a desync between
// "kb-open is set" and "a keyboard is actually on screen" is visible on-device.
// Gated by debugEnabled — zero cost in production. See soft-keyboard-debug.md.
(function keybarHud() {
  if (!debugEnabled) return;

  // Latest numbers the iframe reports about ITS OWN viewport (Fixture 2).
  window.__kbIframe = window.__kbIframe || { gap: null, innerH: null, vvH: null, active: '', at: 0 };

  // Ring buffer of the last 8 kb-relevant events, newest last.
  const log = [];
  function note(tag) {
    log.push(`${(performance.now() / 1000).toFixed(1)} ${tag}`);
    while (log.length > 8) log.shift();
  }
  window.__kbNote = note; // let the message handler push into the same log

  function shellInfo() {
    const standalone = window.matchMedia('(display-mode: standalone)').matches
      || window.navigator.standalone === true;
    return standalone ? 'PWA' : 'tab';
  }

  let el;
  function render() {
    if (!el) {
      el = document.createElement('div');
      el.id = 'kb-hud';
      el.style.cssText = [
        'position:fixed', 'top:0', 'left:0', 'z-index:99999',
        'font:10px/1.35 ui-monospace,Menlo,monospace', 'white-space:pre',
        'color:#0f0', 'background:rgba(0,0,0,.82)', 'padding:4px 6px',
        'pointer-events:none', 'max-width:62vw', 'border-bottom-right-radius:6px',
      ].join(';');
      document.body.appendChild(el);
    }
    const vv = window.visualViewport;
    const parentGap = vv ? Math.round(window.innerHeight - vv.height - vv.offsetTop) : -1;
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
      `KB ${shellInfo()}  innerH=${window.innerHeight} vvH=${vv ? Math.round(vv.height) : '-'} off=${vv ? Math.round(vv.offsetTop) : '-'}\n` +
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

To make the **event log** capture the postMessage signals too, add one line at the top of the existing `window.addEventListener('message', (e) => { ... })` handler in `index.html`, right after `const data = e.data; if (!data) return;`:

```js
  if (window.__kbNote && typeof data.type === 'string' && data.type.startsWith('hearthbay:'))
    window.__kbNote(data.type.replace('hearthbay:', '') + (('open' in data) ? `(${data.open ? 'O' : 'x'}${Math.round(data.height||0)})` : ''));
```

### Fixture 2 — Iframe viewport echo (ttyd side)

The parent can't see the iframe's `visualViewport` numbers — only the boolean-ish `hearthbay:kb` summary. To compare the two engines' views of the *same* keyboard (the crux of **H1** and **H5**), have the iframe echo its raw numbers + its own `activeElement`.

Add to `touch-scroll.js`, inside the existing `reportKbState()` IIFE, replacing its `send()` body (or alongside it):

```js
  function send() {
    var gap = window.innerHeight - vv.height - vv.offsetTop;
    var open = gap > 100;
    var ae = document.activeElement;
    try {
      window.parent.postMessage({
        type: 'hearthbay:kb',
        open: open,
        height: Math.max(0, gap),
      }, '*');
      // Debug-only raw echo. Parent ignores it unless the HUD is active.
      window.parent.postMessage({
        type: 'hearthbay:kbdebug',
        gap: Math.round(gap),
        innerH: window.innerHeight,
        vvH: Math.round(vv.height),
        offTop: Math.round(vv.offsetTop),
        active: ae ? (ae.tagName.toLowerCase() +
          (ae.className ? '.' + String(ae.className).split(' ')[0] : '')) : 'none',
      }, '*');
    } catch (_) {}
  }
```

Then in `index.html`'s `message` handler, add a branch (near the other `data.type` checks) to stash it for the HUD:

```js
  if (data.type === 'hearthbay:kbdebug') {
    window.__kbIframe = {
      gap: data.gap, innerH: data.innerH, vvH: data.vvH,
      active: data.active, at: performance.now(),
    };
    return;
  }
```

Now the HUD's `iframeGap=` vs `parentGap=` line is the **direct H1 test**: if they diverge for the same physical keyboard, the two documents disagree about viewport semantics.

### Fixture 3 — One-tap state snapshot (for bug reports over the tunnel)

Typing numbers off a phone screen is error-prone. This copies the full HUD state to the clipboard so a failure can be pasted into an issue verbatim.

> **Don't** reuse the keybar `×` long-press — it already opens the settings drawer (`openSettingsDrawer()` at `LONG_PRESS_MS`). Instead, make the **HUD overlay itself** the trigger: in Fixture 1 change `'pointer-events:none'` to `'pointer-events:auto'` and add `el.addEventListener('click', snapshotKbState)` after the element is created. Tapping the HUD then copies state; nothing else changes.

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
  navigator.clipboard?.writeText(text).then(
    () => showToast('KB state copied', { type: 'info' }),
    () => console.log('[kbsnap]', text),
  );
}
```

---

## 5. Decision matrix — read the HUD, name the cause

Reproduce the bug, glance at the HUD (or copy a snapshot), and match the row. "keyboard?" = is an OS keyboard physically visible on screen.

| keyboard? | parentGap | iframeGap | fallback | pin | activeEl | realSig | ⇒ Root cause |
|:--------:|:---------:|:---------:|:--------:|:---:|----------|:------:|--------------|
| **no** | ~0 | ~0 | `keydown`/`tap` | 0 | not textarea | 0/1 | **H3** sticky fallback — bar pinned at 400 with no kb. Fix: tighten `clearProvisionalKbOpen`. |
| **no** | ~0 | ~0 | `-` | **>0** | anything | — | **H4** manual pin floor. Fix: surface/auto-clear the per-session pin. |
| **yes** | **~0** | **>150** | any | 0 | textarea | 0 | **H1** `resizes-content` on parent — parent vv blind to kb; only iframe sees it. Fix: align `interactive-widget`. |
| **yes** | >150 | ~0 | any | 0 | textarea | 1 | **H1 (mirror)** iframe blind, parent sees it — viewport semantics inverted between docs. |
| **no** | ~0 | ~0 | `-` | 0 | **body/button** | — | **H2** focus lost — keyboard never raised. Fix: refocus `.xterm-helper-textarea` on session-enter & after key taps. |
| **no** | ~0 | ~0 | `-` | 0 | textarea | — | **H2** focus OK but no gesture raised kb (iOS needs a *direct* tap in the field). Tap terminal body to confirm. |
| **stuck-open** | dropped to ~0 | last said open | `-` | 0 | textarea | 1 | **H5** `iframeReporting` latch holding `kb-open` ~2s after dismiss. Fix: shorten latch / honor parent collapse. |
| varies by shell | — | — | — | — | — | — | **H6** — log `shell` and compare; pick the failing shell and re-run the matrix within it. |

The two **bold-cell** H1 rows are the decisive ones: if `parentGap` and `iframeGap` disagree by >150 for one physical keyboard, you have proof of the viewport-semantics mismatch and H1 is confirmed regardless of anything else.

---

## 6. Candidate fixes (gated behind the diagnosis above — don't apply blind)

Ordered to apply **after** the matrix names a cause. Each is small and reversible.

1. **H1 — unify viewport semantics.** Decide on one model and make both documents agree.
   - *Option A (recommended):* drop the viewport-meta rewrite from `touch-scroll.js` entirely (iframe metas are ignored anyway), and on the **parent** switch to `interactive-widget=resizes-visual` so the gap math (`innerHeight - vv.height`) is correct by construction. Re-test the keybar-bottom inset in PWA + tab.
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
Open a session, tap into the terminal, **type one key**, and read the HUD's middle line. If `parentGap` and `iframeGap` disagree while a keyboard is visible → **H1**, fix the viewport meta. That single comparison resolves the most likely cause and is the reason Fixture 2 exists.

