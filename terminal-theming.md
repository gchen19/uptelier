# Terminal theming — design

Status: built, Phases 1–4, and merged to `main` in June 2026 (#15). Builds on the
Appearance theme system from the same branch (see `public/style.css`
`[data-theme]` blocks and the appearance controller in `public/index.html`).

## What was built

You choose under **Settings → Terminal theme** and **Terminal accent**; for one
terminal, hold **×** on the key bar
([Settings drawer](docs/phone.md#settings-drawer-long-press-)). The sheet that is
called "Appearance" below is titled **Settings** today.

All four phases are there, in `public/index.html`. What changed since:

- **No iframe by default.** The terminal is part of the page, so
  `postTermTheme()` sets the colours on it directly. The injected
  `terminal-theme.js` and the messages between the two documents, described below,
  serve only `UPTELIER_TERM=ttyd`.
- **The messages view** uses the same colours.
- **Eight themes:** Ember, Midnight, AMOLED, Monokai and Nord are dark; Daylight,
  Paper and Solarized are light.
- **More agents** can have a theme of their own: Claude, Antigravity, Gemini,
  Copilot and OpenCode. What runs in the window decides which one it is; the
  session's name counts only while that isn't known.
- **The accent** is one 3 px line under the session header, and it replaces the
  main accent colour inside the terminal view, for example on active keys of the
  key bar. There is no further tint on the header.
- **Not built:** passing the colours in the iframe's address against the flash, and
  a free colour per window. There are eight preset colours.

## Why

The Appearance feature themes the uptelier *chrome* (list view, headers,
keybar, file browser, sheets) but stops at the terminal. The embedded ttyd /
xterm.js surface keeps its stock palette — a stark black rectangle that clashes
badly under the light themes (Paper, Solarized) and ignores the user's choice
entirely.

Two goals:

1. **Global terminal theme** — the xterm surface (background, foreground, cursor,
   16 ANSI colors) should follow whichever dashboard theme the user picked, and
   re-skin live when they switch, with no reconnect.
2. **Per-terminal recognition** — when you're hopping between several agents on a
   phone, you want to know *at a glance* which terminal you're in. A terminal can
   carry a **local override**: by default it matches the dashboard theme, but the
   user can opt into colour-coding **by agent type** (claude / gemini / copilot), or set a **custom colour per window**.

## Scope

In scope: the **xterm terminal surface** (layer ③ below) plus a per-window
**accent strip** for recognition.

Out of scope (deliberately):

- **tmux status bar + shell prompt colours** (the green `[session] …` bar, `PS1`,
  `LS_COLORS`). These are terminal *content* drawn server-side by tmux and the
  shell, shared across every viewer of that session — they can't follow a
  per-device theme choice without fighting other clients. Remapping the xterm
  ANSI palette (below) shifts them coarsely as a side effect; we don't try to
  target them precisely. Theme them once, globally, via tmux/shell config if ever
  desired.
- **Terminal font size.** Intentionally decoupled from the Appearance text-size
  control. It has its own setting now, **Settings → Shell text**;
  `TTYD_FONT_SIZE` counts only for the ttyd fallback.
- The **browser URL/toolbar tint** (layer ①) is already handled by the dynamic
  `<meta name="theme-color">` the appearance controller maintains; nothing more
  to build there (and it doesn't exist at all in standalone PWA mode).

### The layers, for reference

| Layer | What | Owner | This doc |
|---|---|---|---|
| ① Browser URL footer | mobile browser chrome | browser (`theme-color`) | already done |
| ② Session header / chrome | uptelier HTML/CSS | `feat/theme-switcher` | done |
| ③ Terminal surface (bg/fg/ANSI) | xterm.js | **this doc** | done |
| ④ tmux status bar + prompt | tmux / shell content | server-side, shared | out of scope |

## Why it's clean to build here

This section and the next describe the ttyd path, the only one there was then.

- ttyd is **proxied same-origin** under `/term/:port/` (`server.js`), so the
  parent page can script into the iframe freely.
- The proxy **already injects `touch-scroll.js`** into the ttyd HTML right before
  `</body>` (`server.js`, `proxyRes` handler). We add a second injected
  script the same way.
- `window.term` — the live xterm.js `Terminal` — is reachable inside the iframe;
  `touch-scroll.js` already drives it (`window.term.scrollToBottom`,
  `term.onData`, `term._core`…).
- A bidirectional same-origin `postMessage` channel between parent and iframe
  already exists (touch-scroll posts keystrokes up; the parent posts down and
  touch-scroll listens).

## Architecture: parent computes, iframe applies

All resolution logic lives in the **parent**. The injected script is dumb — it
just applies whatever palette it's handed. This keeps the iframe free of
localStorage access and precedence rules.

```
[parent index.html]                          [injected terminal-theme.js, in ttyd iframe]
 currentTermPalette()                    ─post {type:'hb-term-theme', theme}─▶ applyXtermTheme(theme)
        ▲                                                                         │
        └───────────── post {type:'hb-term-ready'} (once window.term exists) ─────┘
```

**Injected `terminal-theme.js`** (~25 lines, mirrors `touch-scroll.js`):

```js
(function () {
  if (window.parent === window) return;            // not in an iframe
  function applyXtermTheme(t) {
    if (!window.term || !t) return;
    try {
      if (window.term.options) window.term.options.theme = t;   // xterm v5
      else if (window.term.setOption) window.term.setOption('theme', t); // v4
    } catch (_) {}
  }
  window.addEventListener('message', function (e) {
    if (e.origin && e.origin !== window.location.origin) return;
    if (e.data && e.data.type === 'hb-term-theme') applyXtermTheme(e.data.theme);
  });
  // Announce readiness once window.term exists so the parent (re)sends.
  var iv = setInterval(function () {
    if (!window.term) return;
    clearInterval(iv);
    try { window.parent.postMessage({ type: 'hb-term-ready' }, '*'); } catch (_) {}
  }, 50);
})();
```

**Parent** posts the resolved palette to
`document.getElementById('terminal-frame').contentWindow` on:

- the `hb-term-ready` handshake (covers the window.term race),
- a dashboard theme change (the appearance controller already has the hook),
- a per-window local-override change.

The parent already tracks `currentSession` / `currentIndex` and caches the
window list (`lastWindows`), which carries each window's `hub` — everything the
resolver needs.

**Load-flash mitigation:** there's a brief window before `window.term` exists
where the terminal paints stock-black. The handshake closes most of it. If it's
objectionable we can additionally pass the resolved palette in the iframe `src`
hash so the injected script applies it the instant the terminal mounts, with no
round-trip. Start without it; add only if the flash is noticeable.

## Palette model

A `TERM_PALETTES` map in `index.html`, alongside `THEMES`,
holds one xterm `theme` object per dashboard theme. The sketch shows the plan; as
built, `background` and `foreground` are not in it. `paletteFor()` takes them from
the theme's `--bg` and `--text`, except that Nord and Solarized keep a
`foreground` of their own:

```js
const TERM_PALETTES = {
  midnight:  { background:'#1a1a2e', foreground:'#e0e0e0', cursor:'#4a9eff', /* +16 ANSI */ },
  amoled:    { background:'#000000', foreground:'#e6e6e6', /* … */ },
  nord:      { /* canonical Nord 16-colour */ },
  solarized: { /* canonical Solarized Light — well-defined upstream */ },
  paper:     { background:'#faf7f2', foreground:'#1f2024', /* readability-tuned light ANSI */ },
};
```

The 16 ANSI keys are `black,red,green,yellow,blue,magenta,cyan,white` and their
`bright*` variants. Dark themes can lean on well-known palettes; the light
themes need a light `background` + dark `foreground` + ANSI colours retuned for
contrast on a light surface (Solarized Light ships a canonical set — free).

Note these are **terminal** palettes, distinct from the CSS `--*` variables that
theme the chrome, though `background`/`foreground` should align with the theme's
`--bg`/`--text` for visual continuity.

## Two-tier resolution: global + local

Each terminal resolves its accent by precedence (highest first). The palette has
its own order since Phase 4, see
[below](#independent-terminal-palette-per-agent).

| Priority | Source | Stored as |
|---|---|---|
| 1 | **Custom per-window** override | `uptelier:term-theme:<session>:<index>` = `'agent'` \| an accent colour; no entry means the global mode |
| 2 | **Agent-type** colour (only when global mode = `agent`) | derived from the agent in the window |
| 3 | **Global** = no accent; the terminal just follows the dashboard theme | — (default) |

One global mode switch:

- `uptelier:term-accent-mode` = `'match'` (default) | `'agent'`
  - **`match`** — terminals just follow the dashboard theme; **no** accent strip
    unless a window has an explicit custom override. *(default — decision #2)*
  - **`agent`** — every terminal also shows its agent-type accent strip by
    default; a per-window custom override still wins.

**Granularity is per window** (`session:index`), not per session — each window is
a different agent/working-dir and deserves its own identity. *(decision #3)*

```js
function resolveTermAccent(session, index) {
  const override = getTermOverride(session, index);
  if (override && override !== 'global') {
    return override === 'agent' ? accentForWindow(session, index) : override; // a colour
  }
  if (getTermMode() === 'agent') return accentForWindow(session, index);
  return null; // no local accent; pure global theme
}
```

The resolved accent (if any) drives the **recognition strip**, not the whole
surface. (Originally the base xterm palette always matched the dashboard theme;
Phase 4 below decouples it — see "Independent terminal palette".)

## Agent-type colour-coding (free reuse)

The agent → accent mapping already exists in the chrome and is reused:

| Agent | accent var | colour |
|---|---|---|
| Claude, and every agent without its own | `--accent-hub` | the theme's main accent: orange in Ember, blue in most others |
| Gemini | `--accent-gemini` | purple |
| Copilot | `--accent-copilot` | green |

`accentForWindow(session, index)` reads the computed value of the matching CSS variable, so
agent colours automatically track the active theme too.

## Recognition cue: accent strip *(decision #1)*

We do **not** wash the whole terminal background per agent (hurts readability,
weak signal). Instead the local override drives a strong, cheap accent layer on
top of the global terminal palette:

- A **3px accent strip** along the top edge of the terminal (between the session
  header and the xterm surface), in the resolved accent colour.
- A matching **tint on the session header**. As built, the strip is the header's
  bottom border, and that is all of the tint.
- While that session is open, the chrome's `--accent-hub` is **locally
  overridden** to the resolved accent (set a property on `#session-view`), so the
  keybar active-state, back button, and FAB also signal the terminal's identity.

When the resolved accent is `null` (mode `match`, no custom override) there is no
strip and the chrome uses its normal theme accent.

## UI surface

The plan. As built: "Terminal accent" in Settings (**Match theme** or **By
agent**), and "Terminal accent — this window" in the drawer behind a long press on
× (**Default**, **By agent** or a colour).

- **Per-window override:** in the session view — a small swatch row added to the
  existing keybar settings drawer (long-press `×` to open), reading e.g.
  *"This terminal: Global · By agent · \<theme swatches\> · Custom…"*. Writes
  `uptelier:term-theme:<session>:<index>` and re-posts the palette immediately.
- **Global accent mode:** a new "Terminal" section in the main-screen Appearance
  sheet with the `match` / `agent` toggle.

## Files touched & ops

- `server.js` — inject `terminal-theme.js` into the ttyd HTML (extend or mirror
  the existing `touch-scroll.js` injection in the `proxyRes` handler).
  **Server change → staging needs `systemctl --user restart uptelier-staging`**
  (unlike the pure-static Appearance work, which needed only a reload).
- `terminal-theme.js` — new, repo root, next to `touch-scroll.js`.
- `public/index.html` — `TERM_PALETTES`, `resolveTermAccent`, postMessage wiring
  into the appearance controller, plus the two bits of UI.
- `public/style.css` — accent-strip + header-tint rules; `#session-view` accent
  override hook.
- Optional `lib/ttyd-manager.js` + `.env.example` — only if we later add a
  spawn-time `-t theme=…` default to kill the load flash globally.

## Phasing

1. **Phase 1 (MVP) — done.** Global terminal palette follows the dashboard theme
   (layer ③, `TERM_PALETTES` + injection + handshake). Mode is effectively
   `match`.
2. **Phase 2 — done.** Agent-type colour-coding + the accent strip (under the
   session header) + local `--accent-hub` remap + the `match`/`agent` toggle in
   the Appearance sheet. Accent is theme-derived, so it tracks theme switches.
3. **Phase 3 — done.** Per-window override in the session settings drawer:
   Default (follow global) / By agent / a preset accent colour, stored at
   `uptelier:term-theme:<session>:<index>`. Precedence: override > global agent
   mode > none. The override drives the recognition accent only (the xterm
   palette still follows the dashboard theme, per decision #1); "custom" is a
   preset colour rather than a free palette swap, resolving the open question
   below in favour of a tight UI.
4. **Phase 4 — done.** Independent terminal palette, selectable per agent type
   (see next section).

## Independent terminal palette (per-agent)

Phases 1–3 kept the terminal's *palette* tied to the dashboard theme (only the
recognition accent varied). Phase 4 decouples them: the terminal can run a
different theme's full xterm palette than the chrome, chosen **per agent type**.

UI — a "Terminal theme" section in the Settings sheet:
- **Default** `<select>`: `Match app theme` (default) or any theme — the
  independent global pick (e.g. set Monokai to make every shell Monokai
  regardless of chrome).
- **Per-agent** `<select>`s (Claude / Antigravity / Gemini / Copilot / OpenCode): `Default`
  (use the global default), `Match app theme`, or a specific theme.

A **per-window palette** picker also lives in the in-session "Session settings"
drawer ("Terminal theme — this window"): Default (defer to agent/global) /
Match app theme / a specific theme. It's reachable mid-session, so you can
re-skin the terminal you're looking at.

Resolution for a session's terminal palette (`resolveTermThemeId`):
**per-window override > per-agent > global default > match (follow chrome)**.

Storage: `uptelier:term-palette` (global), `uptelier:term-palette:<agent>`
(per agent), `uptelier:term-palette-win:<session>:<index>` (per window). The
palette is pushed to the live terminal on change, on open (handshake), and on
theme switch — `currentTermPalette()` is session-aware.

This is orthogonal to the Phase 2/3 recognition accent: a terminal can run the
Monokai palette *and* carry a gemini-purple accent strip. The agent type is what
runs in the window (`agentTypeForWindow()`).

## Decisions (resolved)

1. Recognition style: **accent strip** under the header, not a full-surface bg tint.
2. Default behaviour: terminals **match the dashboard theme**; colour-by-agent is
   **opt-in** via the global mode switch.
3. Override granularity: **per window** (`session:index`).
4. Tracked as this doc; merged to `main` with the `feat/theme-switcher` branch.

## Open / deferred

All settled:

- The load-flash mitigation (palette via `src` hash) was not built. The terminal
  that is the default now gets its colours when it is created.
- Paper has its own tuned ANSI colours in `TERM_PALETTES`.
- `custom` per window is a choice of eight preset accents (`TERM_PRESETS`); the
  palette per window is one of the named themes.
