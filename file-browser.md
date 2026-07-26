# File browser — design

Status: implemented (v1).

## Why

Image upload made hearthbay one-directional: you can push a screenshot *in* to
an agent, but you can't pull anything *out*. When Claude (or Gemini/Copilot)
generates a PNG, an STL, a report, or edits source in its working directory,
there was no way to see or retrieve it from a phone — you had to SSH/SCP back
to the host. This closes that gap and turns hearthbay from "remote control"
into "actually work with agents away from your desk."

The enabler already existed: every tmux window reports its working directory as
`#{pane_current_path}` (surfaced in `/api/windows`). So the browser is rooted at
the agent's *current working directory* — a streamlined, session-scoped view of
"what did this agent just make," not a generic whole-filesystem browser.

## UX flow

1. Open a session, tap the 📁 button in the session header.
2. A full-screen Files view overlays the terminal, listing the agent's working
   directory (dirs first, then files; size + type icon per row). A tappable
   breadcrumb shows where you are; there is no way to navigate above the root.
   If the terminal's directory is in a git repo with worktrees, a **root
   switcher** appears in the header: the terminal cwd is selected by default,
   and each worktree is listed by branch, tagged with which window's agent owns
   it (*this agent* / another window / unclaimed). Pick one to browse it
   instead. With no worktrees the switcher is hidden and nothing changes.
3. Tap a folder to descend. Tap a file:
   - **image** (png/jpg/webp/gif/heic/…): opens a full-screen lightbox; a
     Download button saves it to the phone.
   - **3D model** (`.stl`): opens an interactive WebGL viewer — 1-finger drag to
     rotate, 2-finger pinch to zoom, 2-finger drag to pan (three.js
     `OrbitControls`) — with a Download button to still pull the file into a
     phone MCAD app. Rendered entirely on-device.
   - **KiCad** (`.kicad_pcb` / `.kicad_sch` / `.kicad_pro`): opens an
     interactive board/schematic viewer — drag to pan, pinch to zoom, with a
     layer list and multi-sheet page switcher in a collapsed sidebar (vendored
     KiCanvas). Rendered entirely on-device. A **Source** button drops to the
     text viewer for anything it can't parse — notably legacy KiCad ≤5 files.
   - **text/code** (js/py/md/json/scad/…): opens a monospace viewer with
     Copy-path (tap-to-copy, like the upload toast) and Download.
   - **pdf**: opens in an in-app overlay (an `<iframe>` with its own × and
     Download), so a PDF stays inside the dashboard chrome instead of being
     hijacked into iOS's inline viewer / Quick Look with no way back. Over
     `FILEBROWSER_INLINE_MAX` it falls back to a download.
   - **anything else** (gcode/zip/office-docs/binaries): triggers a download so
     the phone's native "Save to Files / Open in…" sheet appears, with a
     "Downloading…" toast so the action isn't silent.
4. The back arrow (←) walks **up one folder at a time**, mirroring the
   breadcrumb; from the root it returns to the live terminal (the session stays
   open underneath the whole time). The client drives this off the `parent`
   field the listing returns — `parent === null` means "at root → exit."

## Architecture

### Server (`server.js` + `lib/filebrowser.js`)

`lib/filebrowser.js` holds the pure logic (no Express) so the security gate is
unit-testable: `resolveJailed`, `isDenied`, `classify`, `listDir`,
`buildDenyConfig`. `server.js` adds thin handlers that re-derive the jail root
from tmux per request — the root is **never** trusted from the client.

Routes, placed after the upload route and before the `/term` proxy mount
(an `app.use` that would otherwise shadow later routes):

```
GET /api/roots/:session/:index                      → selectable roots JSON
GET /api/files/:session/:index?path=<rel>&root=<abs>          → directory listing JSON
GET /api/files/:session/:index/raw?path=<rel>&root=<abs>&download=1  → stream one file
```

The listing returns `{ root, path, parent, truncated, entries:[{name,type,size,
mtime,kind}] }`; `parent === null` at the root enforces "confined to subtree."

A shared `withJail(req, res, fn)` preamble does, in order: gate on
`FILEBROWSER_ENABLED` → `validateSession`/`validateIndex` → `paneCwd` (read the
window's live cwd via `tmux display-message -p '#{pane_current_path}'`) → if a
non-default `?root` was supplied, verify it against the freshly recomputed
allowlist (`worktrees.isAllowedRoot`) → `resolveJailed(root, ?path)` →
`isDenied(abs)` → `fn(abs, root)`. Jail errors carry `.status` (400/403/404) and
map straight to the response, the same convention the upload route's multer
errors use.

### Worktree roots (`lib/worktrees.js`)

By default the only root is the window's live `pane_current_path`. When the
terminal sits in a git repo, `GET /api/roots` also offers the repo's git
worktrees so a window can browse the throwaway worktree its agent is building
in. `buildRoots()` returns `[{ path, kind:'terminal'|'worktree', label, branch,
owner, isDefault }]`: root 0 is always the terminal cwd; worktrees follow,
self-owned first.

- **Discovery** — `git -C <pane-cwd> worktree list --porcelain`, parsed by the
  pure `parseWorktreePorcelain()`; `bare`/`prunable` entries and any dir equal
  to the terminal cwd are dropped. Any failure (not a repo, git missing) → just
  the terminal root.
- **Ownership (Tier 2)** — for each of our tmux windows, `tmux list-panes -a`
  gives `pane_pid`; we walk the process subtree via `/proc/<pid>/stat` and read
  each `/proc/<pid>/cwd`, then match those cwds against the worktree paths. A
  worktree whose owner is the requesting window is tagged `owner:'self'`,
  another window's by `{session,index,name}`, none by `null`. Agents only hold a
  worktree cwd during a tool run, so a 5-minute last-seen cache keeps the label
  stable while idle. Linux-only and best-effort: any failure → `owner:null`.
- **Ownership (Tier 3, optional hook)** — a Claude Code hook
  (`scripts/hooks/worktree-notify.js`) POSTs the agent's `$TMUX_PANE` + worktree
  cwd to `POST /api/agent-cwd` on `EnterWorktree`/`ExitWorktree`. The server maps
  that pane id to a window and uses it as a higher-priority, instantly-fresh
  owner than the /proc poll (and clears it on exit). Strictly a *labelling*
  signal — `recordAgentCwd` never touches the browse allowlist, so a bogus post
  can only mislabel ownership, never widen a jail. Optional: without the hook,
  Tier 2 still attributes worktrees, just best-effort. See "Tier 3 hook" below.
- **Selection is not trust** — the client passes the chosen root back as
  `?root=`; `withJail` recomputes the allowlist (`computeAllowlist` = live pane
  cwd + its worktrees, realpath'd, deny-filtered) and 403s anything not in it,
  so the picker can never widen the jail.

### Tier 3 hook (optional)

`scripts/hooks/worktree-notify.js` is a dependency-free Node hook. It reads the
PostToolUse JSON on stdin, takes the worktree path from `tool_response`
(falling back to `tool_input.path`), reads `$TMUX_PANE` from its inherited env,
and POSTs `{ pane, cwd, event }` to hearthbay — silently, never blocking or
failing the tool call. `ExitWorktree` sends an empty cwd to clear the override.
Point `HEARTHBAY_URL` at the server if it isn't on the default
`http://127.0.0.1:7682`.

It installs itself. `npm run setup` (via `install-launchagent.sh` /
`install-systemd.sh`) runs `scripts/install-claude-hook.sh`, which idempotently
merges the entry below into the **user-level** `~/.claude/settings.json` (so it
fires across all repos/sessions, not just this one) using this repo's absolute
hook path. The merge is non-destructive — it backs the file up, preserves every
existing key, and never duplicates the hook on re-run; re-running just refreshes
the command path. Run it standalone with `npm run install-claude-hook`. The
registered entry:

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "EnterWorktree|ExitWorktree",
        "hooks": [
          { "type": "command", "async": true, "timeout": 5,
            "command": "node /home/you/hearthbay/scripts/hooks/worktree-notify.js" }
        ]
      }
    ]
  }
}
```

**Server dependencies:** none added. Listing/stat/stream use Node built-ins
(`fs`, `path`); content-type comes from a local extension map. `package.json` is
unchanged — consistent with the project's minimal-deps posture. No syntax
highlighting in v1 (a monospace `<pre>` is readable on a phone and ships
nothing); if wanted later, vendor a single minified highlighter into `public/`
rather than a CDN, to keep the offline/no-external-deps posture.

`classify()` returns a `kind` of `image | model | ecad | text | pdf | other`.
`.stl` is the sole `model` kind today; it is served **inline** (so the
in-browser viewer can `fetch()` the bytes) and capped separately at
`FILEBROWSER_MODEL_MAX`. `.pdf` is `kind:'pdf'` and also served inline
(`application/pdf`, under `FILEBROWSER_INLINE_MAX`) so the iframe overlay can
render it; everything not image/model/ecad/text/pdf stays `other` and is forced
to download.

## KiCad (ECAD) viewer

`kind:'ecad'` covers `.kicad_pcb`, `.kicad_sch`, and `.kicad_pro` — rendered
on-device by a vendored [KiCanvas](https://github.com/theacodes/kicanvas)
(MIT), the same "vendor it, lazy-import it, mount it in an overlay" shape as the
three.js STL viewer. Capped at `FILEBROWSER_ECAD_MAX` (20 MiB) rather than the
1 MiB text cap: KiCad files are text, but a dense multi-layer board is verbose
enough to clear 1 MiB.

**Exactly those three extensions**, because those are the three KiCanvas's
virtual filesystem admits. Every other KiCad format is text and sits in
`TEXT_EXT` instead, so it opens in the `<pre>` viewer rather than a viewer that
would render it blank: `.kicad_mod`/`.kicad_sym` (libraries — KiCanvas renders
boards/schematics/projects, not standalone footprints), `.kicad_prl`,
`.kicad_dru`, `.net`, and the legacy KiCad ≤5 `.sch`/`.pro`/`.brd`.

**KiCad 6+ only.** KiCanvas cannot parse KiCad 5 files. That is why the legacy
extensions are classified `text` and why the ECAD overlay carries a **Source**
button that drops to the text/hex viewer — the escape hatch for anything the
renderer gets wrong, which matters while KiCanvas is still self-described alpha.

**Files are passed inline, not by URL.** `<kicanvas-source>` accepts either a
`src` URL or inline content. URLs are unusable here: KiCanvas names a fetched
file with `basename(url.pathname)`, and the raw route carries the filename in a
query parameter (`/api/files/:s/:i/raw?path=…`), so every file would be named
`raw`, fail KiCanvas's extension check, and render an **empty canvas with no
error**. Inline sources take an explicit `name`, so the client fetches the bytes
through the ordinary jailed endpoint (exactly as the STL viewer does) and hands
them over already named.

**Sibling loading.** KiCanvas resolves a schematic's sub-sheets *by filename*
through its VFS, and a `.kicad_pro` carries only project metadata with no
drawable page of its own. Both are therefore useless without their neighbours,
so `openEcadView()` also loads sibling files from the directory listing already
on screen — `.kicad_sch` siblings for a schematic, schematics and boards for a
project, and nothing for a board (self-contained). Verified both ways: with the
sibling present the sub-sheet resolves, and without it KiCanvas logs
`file "sub.kicad_sch" is not existed, skip it` and silently drops the sheet.

The set is scoped by what was tapped on purpose — hand KiCanvas a board *and* a
schematic together and it opens on the schematic, which would make tapping a
`.kicad_pcb` look like it opened the wrong file. Siblings are capped at 24 and
come from the current listing, so this needs no extra directory read and can
only ever name files the jail has already vetted.

**Provenance.** `public/vendor/kicanvas/kicanvas.js` is built from upstream
commit `b031159` (`npm ci && npm run build`); the build is reproducible and the
result is byte-identical to the bundle published at kicanvas.org
(sha256 `ca910f25…65ab7`). `public/vendor/kicanvas/LICENSE.md` carries the
provenance header, the MIT notice upstream requires distributions to include,
and its own third-party notices. The minified bundle has no banner of its own.

**Known rough edges** (upstream, worth knowing before filing bugs): the initial
view fits the whole drawing sheet rather than the board, so content starts small
on a phone and needs a pinch-zoom — KiCanvas's `zoom` attribute is documented
but not yet implemented. Upstream also never calls `WEBGL_lose_context`, so the
wrapper's `dispose()` walks the shadow roots and drops the contexts itself;
without that, repeated opens would exhaust the browser's ~16-context budget.

### Client (`public/index.html` + `public/style.css`)

A third top-level view (`#files-view`), toggled with the existing
`.view.active` mechanism (no router). The image lightbox, **3D model viewer**,
code viewer, and **PDF viewer** are `hidden`-toggled overlays inside it, all
sharing one open/close + Download + Escape pattern. Reuses `escapeHtml`,
`showToast` (with the tap-to-copy path affordance from the upload feature), the
card/badge visual language, and safe-area-aware headers. No polling in this
view — it layers over the already-open session.

**Viewer teardown.** Closing a viewer must fully unwind it or the dashboard can
crash: the lightbox's pointer/wheel/`resize` listeners are bound through an
`AbortController` that `closeLightbox()` aborts (no leaked `resize` firing
against a hidden image), `img.onload`/`onerror` are cleared before `src` so a
late load can't measure a torn-down element, and `fbZoomMeasure` bails when the
overlay is hidden. The async `openModelView`/`openCodeView`/`openPdfView` fetches
carry a generation counter (bumped on close) and no-op if the viewer was closed
mid-load; `closePdfView` clears the iframe `src` to stop a half-loaded fetch.

**3D viewer (`public/vendor/stlviewer.js` + vendored three.js).** three.js core
(`three.module.min.js`, ~670 KB) plus `STLLoader` and `OrbitControls` addons are
vendored under `public/vendor/three/` (pinned, not on a CDN — same offline /
no-external-deps posture as everything else here). An importmap in `index.html`
resolves the bare `three` / `three/addons/` specifiers. The viewer module is
**dynamic-`import()`ed on first `.stl` tap**, so the core never weighs down the
dashboard's initial load. `mount(container, arrayBuffer)` parses the STL,
recentres it, frames the camera to the bounding sphere, and wires
`OrbitControls`; it renders on demand (no idle `requestAnimationFrame`) and
returns a `dispose()` that frees the WebGL context — `closeModelView()` must call
it, since browsers cap live GL contexts at ~16. Over the cap the `/raw` 413 falls
back to a native download, mirroring the lightbox.

## Security

There is no auth (single-user, Tailscale-only — same posture as upload). The new
risk is **path traversal / arbitrary file disclosure**, which is more dangerous
than upload's filename→tmux risk, so it is hardened in depth. The browser is
strictly **read-only**.

1. **Realpath jail (`resolveJailed`) — the primary defense.** Every client
   `?path` is rejected if absolute or containing a NUL, then
   `path.resolve(realRoot, rel)` collapses `..`, and `fs.realpathSync` on the
   resolved candidate resolves symlinks. The result must equal `realRoot` or
   start with `realRoot + path.sep` (the `+ sep` guard defeats the
   `/proj` vs `/proj-evil` prefix trap). A symlink pointing outside the jail
   resolves outside `realRoot` and is rejected — both on read and in listings.
2. **Secret deny-list (`isDenied`)** — names blocked regardless of how they're
   reached, matched per path segment, case-insensitively: `.git`, `.env`,
   `.env.*`, `.ssh`, `.aws`, `.gnupg`, `.npmrc`, `.netrc`, `.pgpass`,
   `.git-credentials`, `id_rsa*`/`id_dsa*`/`id_ecdsa*`/`id_ed25519*`, `*.pem`,
   `*.key`, plus anything under `~/.hearthbay`, `~/.ssh`, `~/.gnupg`, `~/.aws`.
   Extend via `FILEBROWSER_DENY`. Applied in listings AND re-checked on every
   raw read.
3. **No HTML/SVG execution** — text/code (including `.html`/`.svg`) is always
   served as `text/plain; charset=utf-8`, never `image/svg+xml` or `text/html`,
   so nothing executes in the dashboard origin. `X-Content-Type-Options:
   nosniff` is always sent; non-image, non-text, non-model files are forced to
   `Content-Disposition: attachment`. STL is inline `model/stl` but is pure
   binary geometry (vertices + facet normals) parsed in the WebGL sandbox — no
   scripting surface, and `nosniff` blocks any reinterpretation.
4. **Size caps** — text inline is capped at `FILEBROWSER_INLINE_MAX` (1 MiB),
   images at `FILEBROWSER_IMAGE_MAX` (25 MiB), models at `FILEBROWSER_MODEL_MAX`
   (50 MiB), KiCad at `FILEBROWSER_ECAD_MAX` (20 MiB); over the cap the server
   returns 413 and the client falls back to Download. Listings are capped at `FILEBROWSER_LIST_MAX` (2000) entries,
   flagged via `truncated`.
5. **No shell** — every subprocess (`tmux`, and `git worktree list` for root
   discovery) is spawned via `execFile`/`execFileSync` with an argument array,
   never a shell string, so file/branch names can't inject. `git` only ever runs
   read-only `worktree list`. `?path` and `?root` lengths are each capped at
   4096; `?root` is additionally constrained to the server-computed allowlist
   (see Worktree roots) — it is never used as a jail root on the client's word.

## Config knobs (env)

| Variable | Default | Description |
|---|---|---|
| `FILEBROWSER_ENABLED` | `1` | Set `0` to disable all `/api/files` routes (503) |
| `FILEBROWSER_INLINE_MAX` | `1048576` (1 MiB) | Text inline-view cap; larger → 413 / download |
| `FILEBROWSER_IMAGE_MAX` | `26214400` (25 MiB) | Image lightbox cap; larger → download only |
| `FILEBROWSER_MODEL_MAX` | `52428800` (50 MiB) | 3D model (`.stl`) viewer cap; larger → download only |
| `FILEBROWSER_ECAD_MAX` | `20971520` (20 MiB) | KiCad viewer cap (`.kicad_pcb`/`.kicad_sch`/`.kicad_pro`); larger → download only |
| `FILEBROWSER_LIST_MAX` | `2000` | Max directory entries per listing |
| `FILEBROWSER_DENY` | (empty) | Extra deny-list globs (CSV), merged with built-ins |
| `FILEBROWSER_WORKTREES` | `1` | Offer the repo's git worktrees as extra roots; `0` confines to the terminal cwd |

## Testing

`scripts/e2e.js` → `runFileBrowserTests()` creates a throwaway tmux window
rooted at a fixture dir (with `a.txt`, `img.png`, `model.stl`, `icon.svg`,
`big.txt`, a subdir, `.env`, `.ssh/id_rsa`, and an `evil → /etc` symlink) and
asserts:

- **Listing:** correct kinds/types; `.env`, `.ssh`, and the escaping symlink are
  hidden; `parent === null` at root; `root` equals the window cwd.
- **Path traversal (security-critical):** `?path=../../../../etc/passwd` → 403,
  `?path=/etc/passwd` (absolute) → 400.
- **Symlink escape:** `?path=evil/passwd` (link to `/etc`) → 403.
- **Secret deny-list:** `?path=.env` and `?path=.ssh/id_rsa` → 403.
- **Raw image:** `image/png` content-type + `nosniff`.
- **SVG safety:** served as `text/plain`, never `image/svg+xml`.
- **STL inline:** `model/stl`, not `attachment`, `nosniff`, bytes round-trip — so
  the viewer can `fetch()` it; `&download=1` flips to `octet-stream` + attachment.
- **STL viewer (browser):** the lazily imported `stlviewer.js` module loads and
  exports `mount()` (proves the importmap resolves `three` + addons), and the
  `#fb-modelview` overlay is present. GPU-free — no WebGL context is created, so
  it stays stable in headless CI.
- **Size cap:** `big.txt` inline → 413, `&download=1` → 200.
- **Validation:** bad session / bad index → 400.

**Unit (`npm test`, `lib/worktrees.test.js`):** `parseWorktreePorcelain` across
main/linked/detached/bare/prunable records, and `isAllowed` — the realpath
membership gate — confirming `..` that resolves *into* an allowed root passes
while a name-prefix sibling (`/proj` vs `/proj-evil`) and non-existent paths are
rejected.

**Manual (out of band):** over Tailscale on a phone, confirm the lightbox renders
and saves, an `.stl` opens in the 3D viewer and responds to rotate/pinch/pan, a
source file opens in the viewer with working Copy-path, and Download pulls the
`.stl` into a MCAD app.

## Out of scope / future

- **Git changed-files + per-file colored diff** for phone code review
  (`/api/git/status` + `/api/git/diff`); the jailed-root helpers are designed to
  accept it without rework.
- **More 3D formats** (`.obj`, `.3mf`, `.ply`, glTF) in the model viewer — the
  `model` kind + `stlviewer.js` are structured to accept more loaders; STL only
  for now.
- **Write operations** (rename/delete/upload-into-tree) — deliberately omitted;
  the browser is read-only.
- **Optional Filebrowser.org escape hatch** (off-by-default, proxied like ttyd)
  only if a true whole-filesystem need materializes.
