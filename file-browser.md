# File browser — design

Status: implemented (v1).

## Why

Image upload made uptelier one-directional: you can push a screenshot *in* to
an agent, but you can't pull anything *out*. When Claude (or Gemini/Copilot)
generates a PNG, an STL, a report, or edits source in its working directory,
there was no way to see or retrieve it from a phone — you had to SSH/SCP back
to the host. This closes that gap and turns uptelier from "remote control"
into "actually work with agents away from your desk."

The enabler already existed: every terminal engine reports a window's working
directory (tmux as `#{pane_current_path}`; surfaced in `/api/windows`). So the browser is rooted at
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
   it (*this agent* / another window's name; no tag when nobody owns it). Pick
   one to browse it instead. With no worktrees the switcher is hidden and nothing changes.
3. Tap a folder to descend. Tap a file:
   - **image** (png/jpg/webp/gif/heic/…): opens a full-screen lightbox; a
     Download button saves it to the phone.
   - **a format with a viewer** (CAD, PCB, chip, documents, tables, media; the
     table is in the [file guide](docs/files.md#what-opens)): opens in the common viewer
     overlay, see [Viewers](#viewers). **Source** drops to the text/hex viewer.
   - **text/code** (js/py/json/scad/…): opens a monospace viewer with
     colours and Download. A `.json` that is a Yosys netlist opens as a drawing
     instead, a `.log` of a known tool as a summary, and an `.html` page has a
     **Preview** button.
   - **anything else**: the text/hex viewer, which decides by the bytes.

   **⋯** on a row, a long press or a right click opens the path sheet: the
   absolute path with **Send to terminal** and **Copy path**. The viewers have it
   behind **⎘**.

   The **clock button** in the header swaps the folder for the files under the
   root that changed last (`GET …/recent`); Back or the button returns.
4. If the selected root is a git repository, a **branch button** appears in the
   header carrying the number of changed files. Tapping it opens the
   **changed-files list** (status letter, path, `+`/`−` counts); tapping a file
   there opens its **colored diff**. That is the phone code-review path — see
   [Git review](#git-review-changed-files--per-file-diff) below.
5. The back arrow (←) walks **up one folder at a time**, mirroring the
   breadcrumb; from the root it returns to the live terminal (the session stays
   open underneath the whole time). The client drives this off the `parent`
   field the listing returns — `parent === null` means "at root → exit."
6. **Any of those viewers may be turned sideways** (#124), including the diff in
   step 4. The rest of the app is portrait-locked on phones, but that lock exists
   for the terminal — soft keyboard plus keybar leave it no usable rows in a
   ~390px-tall viewport — and none of it is on screen behind a viewer. A PCB is a
   rectangle and a schematic sheet is landscape A4, so portrait was letterboxing
   the content the viewer exists to show. See *Landscape* below.

## Architecture

### Server (`server.js` + `lib/filebrowser.js`)

`lib/filebrowser.js` holds the pure logic (no Express) so the security gate is
unit-testable: `resolveJailed`, `isDenied`, `classify`, `listDir`,
`buildDenyConfig`. `server.js` adds thin handlers that re-derive the jail root
from the terminal engine per request — the root is **never** trusted from the client.

Routes, placed after the upload route and before the `/term` proxy mount
(an `app.use` that would otherwise shadow later routes):

```
GET /api/roots/:session/:index                      → selectable roots JSON
GET /api/files/:session/:index?path=<rel>&root=<abs>          → directory listing JSON
GET /api/files/:session/:index/raw?path=<rel>&root=<abs>&download=1  → stream one file
GET /api/files/:session/:index/stat?path=<rel>&root=<abs>     → size, mtime, kind of one file
GET /api/files/:session/:index/recent?root=<abs>              → the files that changed last
GET /api/git/status/:session/:index?root=<abs>                → changed files JSON
GET /api/git/diff/:session/:index?path=<rel>&root=<abs>&old=<rel>&untracked=1&context=N
                                                              → one file's diff JSON
GET  /api/resolve/:session/:index?path=<name>                 → the file a name in a message means
POST /api/resolve/:session/:index                             → which of many names exist
POST /api/outside/:session/:index                             → a grant for one file outside the root
POST /api/preview/:session/:index                             → the address of an HTML preview
GET  /preview/<token>/<path>                                  → the page and its files
POST /api/agent-cwd                                           → the worktree hook's signal
```

The last six are described under [Links to files](#links-to-files),
[Security](#security) and [Tier 3 hook](#tier-3-hook-optional).

The listing returns `{ root, path, parent, truncated, entries:[{name,type,size,
mtime,kind,viewer?}] }`; `parent === null` at the root enforces "confined to subtree."

`/recent` (`lib/recent-files.js`) walks breadth first and stops after 5,000
folders, 60,000 files or 2.5 s, saying so with `truncated`. It skips hidden and
dependency folders, looks into build folders last and only for files with a
viewer, and applies the jail and the deny list to every entry like a listing.

A shared `withJailRoot(req, res, fn)` preamble does, in order: gate on
`FILEBROWSER_ENABLED` → `validateSession`/`validateIndex` → cap the `?path` /
`?root` lengths at 4096 → `backend.paneCwd` (ask the engine for the window's live
cwd; on tmux that is `#{pane_current_path}`) → if a non-default `?root` was
supplied, verify it against the freshly recomputed allowlist
(`worktrees.isAllowedRoot`) → `fn(root, rel)`.

`withJail(req, res, fn)` wraps that with the path jail — `resolveJailed(root,
?path)` → `isDenied(abs)` → `fn(abs, root)` — and is what the listing and
`/recent` use. `/raw` and `/stat` go through `withFile`, which is the same but also
takes a grant for one file outside the root (see [Security](#security)). Jail errors carry `.status` (400/403/404) and map straight to the response,
the same convention the upload route's multer errors use. The git routes take the
root gating but jail their path differently (see below), which is the only reason
the preamble is split in two.

### Worktree roots (`lib/worktrees.js`)

By default the only root is the window's live working directory. When the
terminal sits in a git repo, `GET /api/roots` also offers the repo's git
worktrees so a window can browse the throwaway worktree its agent is building
in. `buildRoots()` returns `[{ path, kind:'terminal'|'worktree', label, branch,
owner, isDefault }]`: root 0 is always the terminal cwd; worktrees follow,
self-owned first.

- **Discovery** — `git worktree list --porcelain` in the terminal's folder, run
  through `runGit` like the [Git review](#git-review-changed-files--per-file-diff)
  and parsed by the
  pure `parseWorktreePorcelain()`; `bare`/`prunable` entries and any dir equal
  to the terminal cwd are dropped. Any failure (not a repo, git missing) → just
  the terminal root.
- **Ownership (Tier 2)** — for each of our windows, the engine's `listPanes()`
  gives the process id; we walk the process subtree via `/proc/<pid>/stat` and read
  each `/proc/<pid>/cwd`, then match those cwds against the worktree paths. A
  worktree whose owner is the requesting window is tagged `owner:'self'`,
  another window's by `{session,index,name}`, none by `null`. Agents only hold a
  worktree cwd during a tool run, so a 5-minute last-seen cache keeps the label
  stable while idle. The walk is Linux-only. The folder the engine
  reports for a pane, or the one the window was started in, is matched as well where
  there is one; without `/proc` that is all there is. Best-effort: any failure → `owner:null`.
- **Ownership (Tier 3, optional hook)** — a Claude Code hook
  (`scripts/hooks/worktree-notify.js`) POSTs the agent's `$TMUX_PANE` + worktree
  cwd to `POST /api/agent-cwd` on `EnterWorktree`/`ExitWorktree`. The server maps
  that pane id to a window and uses it as a higher-priority, instantly-fresh
  owner than the /proc poll, for 30 minutes (and clears it on exit). It needs a
  tmux pane id, so it does nothing on the native engine. Strictly a *labelling*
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
and POSTs `{ pane, cwd, event }` to uptelier — silently, never blocking or
failing the tool call. `ExitWorktree` sends an empty cwd to clear the override.
Point `UPTELIER_URL` at the server if it isn't on the default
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
            "command": "node /home/you/uptelier/scripts/hooks/worktree-notify.js" }
        ]
      }
    ]
  }
}
```

**Server dependencies:** none added. Listing/stat/stream use Node built-ins
(`fs`, `path`); content-type comes from a local extension map. `package.json` is
unchanged — consistent with the project's minimal-deps posture. Code is coloured
in the page by `public/viewers/highlight.js`, our own, not from a CDN, to keep the
offline/no-external-deps posture. The text is shown first and the colours follow.

`classify()` returns a `kind` of `image | view | text | other`. `kind:'view'`
carries `viewer`, the name of the module that opens the file (see
[Viewers](#viewers)). Its bytes are served **inline**, so the viewer can `fetch()`
them, up to a cap that goes by the viewer: `FILEBROWSER_MODEL_MAX` for meshes,
`FILEBROWSER_ECAD_MAX` for KiCad, none for audio and video, `FILEBROWSER_VIEW_MAX`
for the rest, PDF included. Images and text are served inline too, up to `FILEBROWSER_IMAGE_MAX` and `FILEBROWSER_INLINE_MAX`. What is none of these is `other`: `/raw` sends it as a
download, except with `?view=1`, which the text/hex viewer uses, up to
`FILEBROWSER_INLINE_MAX`.

## Git review (changed files + per-file diff)

`lib/gitreview.js` + two routes, added in #45. The goal is narrow: read a
worktree's changes on a phone over Tailscale without dropping into the terminal.
Deliberately **not** in scope: staging, committing, discarding, or amending —
there is no endpoint that could do any of them, which keeps the whole browser's
read-only promise intact.

```
GET /api/git/status/:s/:i?root=<abs>
  → { root, repo, branch, head, detached, truncated,
      files: [{ path, oldPath, x, y, status, staged, unstaged, untracked,
                unmerged, isDir, insertions, deletions, binary }] }

GET /api/git/diff/:s/:i?path=<rel>&root=<abs>&old=<rel>&untracked=1&context=N
  → { root, path, oldPath, untracked, binary, truncated,
      insertions, deletions,
      hunks: [{ header, section, oldStart, oldLines, newStart, newLines, file,
                lines: [{ t:'add'|'del'|'ctx'|'nonl', oldNo, newNo, text }] }],
      files: [{ oldPath, newPath, oldMode, newMode, binary, insertions,
                deletions, hunkCount }] }
```

- `status` is `modified | added | deleted | renamed | copied | untracked |
  unmerged | typechange`, collapsed from the porcelain `XY` pair with renames and
  worktree deletions taking precedence (`RM` is reported as a rename — that is
  what a reviewer needs to know; `RD` as a deletion, with the origin kept in
  `oldPath`).
- **Not a repo is not an error.** `{ repo:false, files:[] }` with a 200, so the
  client just doesn't show the button. Same for git being absent.
- `?old=` is the rename origin. git pairs a rename only when handed **both**
  pathspecs, so without it a renamed file diffs as a whole-file addition. The
  client fills it from the status listing; it is validated and deny-checked
  exactly like `?path`.
- `?untracked=1` switches to `git diff --no-index /dev/null <file>` — the only way
  to see a new file's contents without staging it, and staging would be a
  mutation.
- `?context=N` (0–20, default 3) is the unified context size. No UI drives it yet.

### Why it shells out to `git`

**`.git` is in `DEFAULT_DENY`, and `isDenied` matches per path segment.** The
file-browser primitives therefore cannot read the repository database at all —
not `.git/HEAD`, not a loose object — and that is exactly the right default for a
browser whose job is to serve file bytes to a phone. So this feature never goes
through them: it asks the `git` binary, which is the only thing that should be
parsing that directory. The deny-list keeps applying to the *paths* the endpoints
name: a changed `.env` is dropped from the listing (its name alone is a leak) and
403s from the diff route, and `?path=.git/config` 403s like any other denied path.

Every invocation goes through `runGit()`, which `lib/worktrees.js` uses too:
`execFile`-style argv (never a shell), off the event loop, 15 s at most; the same
command asked for again while it runs shares the one run. For the listing and the worktrees a failure
degrades to an empty result; a diff that git can't make is an error (500, or 404
outside a repository). Running out of time is a 504, except for the worktree list, which is then empty.
What matters here:

- **`--no-optional-locks` on every call.** `git status` normally rewrites the
  index to refresh its stat cache; a browse must not write to a repo an agent is
  working in. `lib/gitreview.test.js` asserts `.git/index` is byte-identical
  after repeated status + diff calls.
- **Explicit `maxBuffer`** (1 MiB unless a call says otherwise, which is fine for
  a worktree list and not for a diff), plus deliberate truncation: over
  `FILEBROWSER_DIFF_MAX` the diff is cut **on a line boundary** and flagged
  `truncated`. A clipped diff still answers "what changed here"; a 413 would not.
  If the output overshoots `maxBuffer` outright, the partial stdout is used and
  the same flag is set.
- **Config hardening** — `-c color.ui=never` + `--no-color` (a user's
  `color.diff = always` would otherwise wrap the output in ANSI escapes and break
  the parser), `--no-ext-diff` / `--no-textconv` (never run a diff driver or
  textconv filter out of repo config), `-c diff.suppressBlankEmpty=false` (keep
  the leading space on blank context lines), `diff.noprefix` and
  `diff.mnemonicPrefix` off (the parser needs `a/` and `b/`), `core.quotepath=false`
  (names with accents as they are), and submodules as one line, without looking at
  the changed files inside them. `lib/git-safe.js` keeps the programs that the
  repository's own config names from running.

### The jail is the root, not the repo

`git status` reports paths relative to the **repository top-level**, which sits
*above* the jail root whenever a pane is cwd'd in a subdirectory. Reporting them
raw would silently widen the browser to the whole repo. So:

1. status runs with a `-- .` pathspec, scoping the walk to the root's subtree;
2. every path is re-based onto the root via `toRootRelative(path, prefix)`, where
   `prefix` comes from git's own `rev-parse --show-prefix`;
3. anything that doesn't land inside the root is dropped (including the
   `sub` vs `sub-evil` prefix trap).

For the diff route the path cannot be `resolveJailed`'d: a **deleted or
renamed-away file has no inode left to realpath**, and those are exactly the
files a review needs. It is jailed lexically instead
(`checkRepoRelPath`: reject empty, NUL, absolute, `C:`-drive, and any `..`
segment on either separator) and then handed to git as a **`:(literal)`
pathspec**. That last detail matters: pathspec magic is honoured even after `--`,
so a bare path could carry `:(top)…` (re-roots at the repository top, escaping a
subdirectory root) or `*` (globs into other files). `:(literal)` makes the value
an exact, cwd-relative filename, so both attempts match *nothing* instead of
something they shouldn't. The value only ever reaches `git`, never `fs` — with one
exception: `?untracked=1` reads the file off disk, so that path *does* get the
full `resolveJailed` + `isDenied` + "is a regular file" treatment, which is what
stops an untracked symlink to `/etc/passwd` from being diffed.

An empty repository (no `HEAD`) diffs against the canonical empty tree
`4b825dc…` instead, so a first-ever file still renders rather than producing
git's "ambiguous argument 'HEAD'".

### Parsing

Pure and unit-tested (`lib/gitreview.test.js`), following
`parseWorktreePorcelain`'s precedent:

- `parseStatusPorcelainZ` — `git status --porcelain=v1 -z`. **-z is the point:**
  it is the only status format with no quoting, so a path with a space, a quote,
  a newline, or non-ASCII bytes arrives verbatim and nothing has to be
  un-escaped. Renames/copies spend a second NUL field on the origin; an untracked
  *directory* arrives collapsed (`?? newdir/`) and stays one row — expanding it
  could mean walking `node_modules`, and tapping it jumps the file browser into
  the directory instead.
- `parseNumstatZ` — one `git diff --numstat -z -M` call supplies `+`/`−` for the
  whole subtree (binary reports `-\t-`; renames use the 3-field form). Untracked
  files have no diff against HEAD, so their counts are `null` rather than paying a
  per-file read.
- `parseUnifiedDiff` — hunks → typed lines, with the `+`/`-`/space marker
  **stripped into `t`** and the line numbers tracked per side. Tolerant by
  design, since the input may be truncated mid-file. A pure rename has no
  `---`/`+++` lines at all, so the paths also come from the `diff --git` header
  and from `rename from`/`rename to`.

### Untrusted diff content

Diff bytes are agent-authored code, and a filename can hold anything the
filesystem allows. Two consequences:

- **The wire format is structure, not markup.** The server returns hunks of typed
  lines, never pre-coloured HTML and never a raw patch the client has to re-parse.
  A line of code that itself reads `@@ -999 +999 @@` or `diff --git a/evil b/evil`
  arrives as *content* with a marker in front of it and cannot be promoted into a
  header (unit-tested).
- **The client builds DOM, not strings.** `renderDiff`/`renderGitList` assemble
  every row with `createElement` + `textContent`; colour comes from the `t` value
  choosing a CSS class. Nothing from the wire is interpolated into markup,
  so this does not depend on escaping being right. e2e feeds `<img src=x onerror=…>` through both renderers and
  asserts zero elements are created.

### Client

Two more `hidden`-toggled overlays inside `#files-view`, the same shape as the
lightbox, the code viewer, the page preview and the common viewer: `#fb-gitview` (changed files) and
`#fb-diffview` (one diff). `#fb-diffview` **must** come after `#fb-gitview` in
the DOM — both are `z-index: 30`, so document order is what stacks the diff above
the list it was opened from. Both register with `pushOverlay` so Android Back
unwinds them one level at a time (#53), and both carry a generation counter so a
fetch that lands after a close is discarded.

The status fetch fires on opening the browser and on switching roots — the change
set belongs to the *root*, so picking the agent's worktree re-reads it (and hides
the button when that root isn't a repo). **↻** in the list reads it again. In the
diff, **File** opens the whole file. Tapping the file of an agent's edit in the
messages opens its diff directly (`openDiffFor`), or the file when it has no
uncommitted change.

Rendering notes: line numbers and the marker sit in their own non-selectable
columns, so copying a block of diff yields the code and not a column of digits;
the hunk header is `position: sticky` so "which lines am I looking at" survives a
scroll; long lines **wrap** by default (a 390 px viewport makes horizontal
scrolling per line worse than a wrapped line) with a Wrap button for when they
shouldn't. It is the same setting as in the text viewer and in the full text of
a log or report (`fbSetWrap`, `uptelier:text-wrap`).

Colours are derived tokens in `public/style.css` (`--diff-add-bg`,
`--diff-del-bg`, `--diff-add-fg`, `--diff-del-fg`) built with `color-mix()` off
the palette accents, so the diff re-skins with all eight themes. They are picked to
hold the #55 a11y floor: line **text** stays `--text` (already ≥4.5:1 on `--bg`
in every theme) over a 10% accent tint that keeps it at ≥4.7:1 (Solarized is the
tight one, 4.74:1), and the marker/gutter colours are mixed *toward* `--text`
until they clear 4.5:1 themselves — bare `--danger` is only 3.0–5.1:1 as text
depending on theme, so it is never used as text here. Add vs delete is carried by
the marker glyph and a left border as well as the tint, so it never rests on
colour alone. Rows are `--btn-tap` (44 px) tall; nothing animates, so the
`prefers-reduced-motion` block has nothing to switch off.

## Viewers

`lib/viewer-types.js` maps extensions to viewers and is the only place to add
one; `classify()` answers `kind:'view'` plus the viewer's name. The bytes are
served as `application/octet-stream` with `nosniff`, whatever they are, and are
parsed by JS in the page. `public/viewers/registry.js` names the module of each
viewer, loaded on its first use.

`public/viewers/host.js` owns the one overlay they all run in (`#fb-viewer`) and
documents the contract at its top: `mount(body, ctx)` returns `dispose()` and,
optionally, `state()`, `snapshot()` and `context()`. The host does the bar, the
back stack, loading and error states, live reload and Ask, so a viewer only
draws.

- **Live reload.** `watchFile()` asks `/stat` every two seconds and acts once two
  answers in a row agree, so a file still being written is left alone. The new
  bytes are fetched before the old view goes; `state()` is handed to the new
  mount. A version that can't be read shows its message, and the last state is
  kept for the version after it. The code viewer, the page preview and the
  lightbox use the same watch.
- **Links.** `ctx.openFile(path)` opens a file seen from the current one's
  folder, on top of it, with its own step in the history. The server jails the
  path like any other.
- **Focus.** It moves into a viewer when that opens and back when it closes, so
  that typing doesn't reach the terminal behind. Escape closes, unless a control
  in the viewer has a use for it.
- **Ask** (`ask.js`, `ask-logic.js`). Sends a message to an agent through
  `POST /api/paste` with `requireAgent`. The page checks the window list and the
  screen; the server then checks again, at that moment, which program is in front
  (process list; on Windows the screen) and that it is at its message box, and
  answers `409` with the reason otherwise. A shell would run the message.
- **Yosys netlists named `.json`.** The page recognises them by content. Above
  the text cap it asks for `/raw?as=netlist`, which the server honours only for a
  `.json` whose first 256 KB look like a netlist, up to `FILEBROWSER_VIEW_MAX`,
  and still as inert bytes. Logs of chip and FPGA tools (`.log`) work the same way
  with `?as=log`.

What was looked at and left out, with the reasons, is in the
[file guide](docs/files.md#what-opens).

## KiCad (ECAD) viewer

The `ecad` viewer covers `.kicad_pcb`, `.kicad_sch`, `.kicad_pro` and
`.kicad_wks`, drawn on-device by a vendored
[KiCanvas](https://github.com/theacodes/kicanvas) (MIT):
`public/viewers/ecad.js` around `public/vendor/ecadviewer.js`. Capped at
`FILEBROWSER_ECAD_MAX` (20 MiB).

A drawing sheet (`.kicad_wks`) is shown around an empty A4 page, because
KiCanvas only draws one together with a schematic.

**Only those extensions**, because the others have nothing KiCanvas can draw.
Every other KiCad format is text and sits in
`TEXT_EXT` instead, so it opens in the `<pre>` viewer rather than a viewer that
would render it blank: `.kicad_mod`/`.kicad_sym` (libraries — KiCanvas renders
boards/schematics/projects, not standalone footprints), `.kicad_prl`,
`.kicad_dru`, `.net`, and the legacy KiCad ≤5 `.sch`/`.pro`/`.brd`.

**KiCad 6+ only.** KiCanvas cannot parse KiCad 5 files. That is why the legacy
extensions are classified `text`, and why a KiCad 5 board, which has the same
extension as a later one, goes to the text viewer with a word about it.

**Damaged files.** KiCanvas reads its files after the element is connected and
lets errors go unhandled, which used to leave an empty canvas and no word.
`viewers/kicad-text.js` first checks that a file is whole; `ecadviewer.js` then
waits until the page is drawn, and turns an error on the way into a message.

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
so the viewer also loads files from the same folder (`ctx.siblings()`) — `.kicad_sch` siblings for a schematic, schematics and boards for a
project, and nothing for a board (self-contained). A damaged or KiCad 5 one is
left out with a message, so that it doesn't take the good sheet along. Sheets that
the loaded ones name in folders below are fetched too, and what those name
(`ctx.sibling()`). Verified both ways: with the
sibling present the sub-sheet resolves, and without it KiCanvas logs
`file "sub.kicad_sch" is not existed, skip it` and silently drops the sheet.

The set is scoped by what was tapped on purpose — hand KiCanvas a board *and* a
schematic together and it opens on the schematic, which would make tapping a
`.kicad_pcb` look like it opened the wrong file. The other files are capped at 24.

**Provenance.** `public/vendor/kicanvas/kicanvas.js` is built from upstream
commit `b031159` (`npm ci && npm run build`); the build is reproducible, and
before our six small patches identical to the bundle published at kicanvas.org
(sha256 `ca910f25…65ab7`). The patches are described in `LICENSE.md`. `public/vendor/kicanvas/LICENSE.md` carries the
provenance header, the MIT notice upstream requires distributions to include,
and its own third-party notices. The minified bundle has no banner of its own.

**Known rough edges** (upstream, worth knowing before filing bugs): KiCanvas
opens on the whole page, where a board is a speck on a phone, so we zoom to the
board ourselves. A selected part or net is named in an Ask, and on a board it is
selected again after a live reload. Upstream never calls `WEBGL_lose_context`, so the
wrapper's `dispose()` walks the shadow roots and drops the contexts itself;
without that, repeated opens would exhaust the browser's ~16-context budget.

### Client (`public/index.html` + `public/style.css`)

A third top-level view (`#files-view`), toggled with the existing
`.view.active` mechanism (no router). The image lightbox, the code viewer, the
page preview and the common [viewer](#viewers) overlay are `hidden`-toggled
overlays inside it, all sharing one open/close + Download + Escape pattern. Reuses `escapeHtml`,
`showToast` (with the tap-to-copy path affordance from the upload feature), the
card/badge visual language, and safe-area-aware headers. The listing is not
polled; only an open file is, every two seconds (see *Live reload* above).

**Viewer teardown.** Closing a viewer must fully unwind it or the dashboard can
crash: the lightbox's pointer/wheel/`resize` listeners are bound through an
`AbortController` that `closeLightbox()` aborts (no leaked `resize` firing
against a hidden image), `img.onload`/`onerror` are cleared before `src` so a
late load can't measure a torn-down element, and `fbZoomMeasure` bails when the
overlay is hidden. The async fetches carry a generation counter (bumped on close)
and no-op if the viewer was closed mid-load. The page preview gets a new
`<iframe>` for every page and version: one that navigates adds its own steps to
the browser's history, and Back would then go through those, or one surface too
far.

**3D viewer (`public/vendor/modelviewer.js` + vendored three.js).** three.js core
(`three.module.min.js`, ~670 KB) plus `OrbitControls` and one loader per format
are vendored under `public/vendor/three/` (pinned to **r160** / npm
`three@0.160.0`, not on a CDN — same offline / no-external-deps posture as
everything else here; `public/vendor/three/LICENSE.md` carries the provenance,
per-file sha256s and the MIT notice). Addon APIs drift between three revisions,
so a newly vendored loader must come from the same release as the core. An
importmap in `index.html` resolves the bare `three` / `three/addons/` specifiers —
its trailing-slash prefix means adding a loader needs the file and nothing else.

The viewer module is **dynamic-`import()`ed on first model tap**, and each
*loader* is `import()`ed inside it on first use of that format, so tapping a
`.stl` never pays for `GLTFLoader` (106 KB) or the `fflate` ZIP reader (81 KB)
`.3mf` needs.

`mount(container, arrayBuffer, name, ctx)` is **async** (loaders are imported on
demand and `GLTFLoader.parse()` is callback-based) and takes the filename,
because the extension is what selects the loader — `/raw` carries the name in a
query parameter, so the response cannot supply it. It parses, recentres on the
origin and hands the parts to `Stage3D` (`public/viewers/stage3d.js`, shared with
the CAD viewer), which has the camera and the tools: views, section, measure,
sizes, parts, edges. It renders on demand (no idle `requestAnimationFrame`) and
returns `{ info, stage, state, snapshot, context, dispose }`. `dispose()` walks the object tree freeing geometries,
materials **and textures** (glTF/3MF bring real ones) and drops the WebGL
context — the caller must call it, since browsers cap live GL contexts at
~16. `parseModel(arrayBuffer, name)` is the same pipeline minus the renderer,
exported so the tests can assert geometry without a GPU.

### Supported 3D formats, and the ones deliberately refused

| Format | Loader | Notes |
|---|---|---|
| `.stl` | `STLLoader` | Binary + ASCII, auto-detected |
| `.obj` | `OBJLoader` | Geometry only — see the `.mtl` note below |
| `.ply` | `PLYLoader` | ASCII + binary; a face-less PLY (a scan) renders as `THREE.Points`, not a mesh, since drawing its vertices as triangles would be garbage |
| `.3mf` | `3MFLoader` + `fflate` | Self-contained zip/OPC container; its own materials and colour groups are kept |
| `.glb` | `GLTFLoader` | Self-contained binary glTF; PBR materials and embedded textures kept |
| `.gltf` | `GLTFLoader` | **Self-contained subset only** — see below |

**`.glb` yes, `.gltf` mostly no.** A `.gltf` is JSON that *references* its
geometry and textures, typically a sibling `.bin` plus image files. `/raw` serves
exactly one file, so those references cannot be resolved, and letting
`GLTFLoader` try would fire relative fetches at the dashboard origin and fail
with a 404 nobody can interpret. `.glb` packs everything into one file, which is
why it is the supported flavour. `.gltf` still goes to the viewer because the
self-contained subset is real — exporters can inline every buffer and image as a
`data:` URI, and a geometry-only `.gltf` may reference nothing — and because
being refused *by name* ("references separate files (`scene.bin`)… re-export as
`.glb`") is far more useful than a silent download. The check is a pre-flight scan
of `buffers[]`/`images[]` for a non-`data:` URI.

**Compressed glTF is refused up front.** `KHR_draco_mesh_compression`,
`EXT_meshopt_compression` and `KHR_texture_basisu` each need their own decoder (a
WASM module, another WASM module, and a transcoder plus basis files). Vendoring
three more binary decoders for the tail of the tail isn't worth the weight, so
`extensionsRequired` is checked before parsing — for a `.glb` by pulling the JSON
chunk out of the container — and the file is refused naming the extension.
Without the pre-flight `GLTFLoader` dereferences the decoder it was never given
and the user gets `Cannot read properties of null`.

**`.obj` materials are not loaded.** An `.obj` names them in a sibling `.mtl`.
Chasing it would mean a second jailed lookup from inside the viewer, and the
payoff is a colour — the geometry, which is what you tap a model to check, is
entirely in the `.obj`. So the mesh renders in the standard CAD grey and the
viewer raises a **toast saying so**, rather than silently dropping half of what
the file means. `.mtl` is in `TEXT_EXT`, so it opens in the `<pre>` viewer.

**STEP, IGES, BREP and FreeCAD** are exact surfaces and need a geometry kernel:
`viewers/cad.js` runs OpenCascade (`occt-import-js`, a 7.6 MB wasm, compressed
once and then cached) in a worker. **Not supported:** `.amf`/`.dae`/`.fbx`/`.3ds`,
another loader's weight each, for formats an agent is unlikely to emit.

**Failure is shown, not swallowed.** A format problem — a `.gltf` with external
references, a Draco `.glb`, corrupt bytes, a file with no renderable geometry —
renders the shared `errorState()` inside the overlay with the viewer's own
message, leaving Download and Source one tap away. A file over the cap (`/raw`
413) says that it is too large and to use Download.

**No open waits for ever.** Requests for files, folders, changes and links go
through `public/file-fetch.js`: 30 s for the answer to begin and 30 s between two
pieces of it, with no limit on the whole, so a slow download runs on and shows
how much is here. What goes wrong is put in plain words with the ways on that
make sense: try again, show the folder, close. After a failure that may pass, the
watch on the file (`watchFile`) shows it as soon as it can be read. On the
server, looking up a terminal's folder ends after 10 s with a 504, or a stuck
engine would hold every file request.

## Landscape (#124)

The file-browser overlays — image lightbox, the common viewer, text/hex, page
preview, changed-file list and diff — are the only surfaces in Uptelier that may be used
sideways on a phone. Everything else stays portrait.

**Why they're exempt.** The portrait lock is a *terminal* accommodation: soft
keyboard + keybar leave no usable rows in a ~390px-tall viewport. A viewer has no
keyboard, no keybar and no text entry — just content that is often wider than it
is tall. A board rendered into a portrait phone is a letterboxed strip with dead
space above and below.

**Opt-in is declarative.** An overlay carries `data-landscape` in the markup;
`setupViewerLandscape()` watches those elements' `hidden` attribute with a
`MutationObserver` and toggles `body.viewer-landscape`. Watching the attribute
rather than hooking the open/close functions is deliberate — the viewers are
closed from six paths (× button, Escape, scrim, Android Back via the #53
back-stack, **Source** swapping one viewer for another, and a failed open's
teardown), and a missed call would leave the app rotatable with a terminal on
screen. The attribute is the one thing every path already touches. A new overlay
opts in by adding the attribute; nothing else.

**Why the changed-file list opts in and not just the diff.** The diff opens *on
top of* the list rather than replacing it, so closing the diff uncovers the list
— another overlay, still with no keybar behind it. Exempting only the diff would
drop the rotate cover onto a surface that is still open.

**Two mechanisms, because the platforms block in opposite directions:**

| | what blocks landscape | what lifts it |
|---|---|---|
| iOS (Safari / PWA) | only our CSS cover — the manifest's `orientation` and `screen.orientation.lock()` are both ignored | `body.viewer-landscape .rotate-prompt { display: none }` inside the existing landscape media query |
| Android (installed PWA) | the manifest field, which is honoured and which no page code can lift | manifest relaxed to `"orientation": "any"`; portrait re-imposed at startup with `screen.orientation.lock('portrait')`, and `unlock()`ed while a viewer is open |

Every orientation call is best-effort: `lock()` rejects with `NotSupportedError`
on iOS and desktop and can throw `SecurityError` outside an installed PWA, so
both are feature-detected and their rejections swallowed. **A refusal is not a
failure state** — it leaves the device freely rotatable, and the CSS cover then
catches landscape exactly as it did before, so the terminal is never left
usable-but-cramped on either platform.

**Two behaviours worth knowing:**

- Rotating back to portrait with a viewer open needs no handling — the cover's
  media query only matches in landscape.
- Closing a viewer *while still sideways* lands on the cover. That is correct:
  what's behind the viewer is the terminal.

Safe-area insets on the left/right (the notch on a sideways phone) are applied to
the overlay bar and the text viewer's `<pre>`, the two places whose contents
can't be panned out from under a cutout. They resolve to `0` in portrait, so
portrait rendering is byte-identical.

**Not verified on-device.** The iOS half is exercised by the e2e suite; the
Android half — whether `screen.orientation.lock()` is honoured in an installed
standalone PWA — is asserted structurally only and wants a real-device check.
The failure mode if it isn't honoured is the pre-existing cover, not a broken
app.

## Security

There is no auth (single-user, Tailscale-only — same posture as upload). The new
risk is **path traversal / arbitrary file disclosure**, which is more dangerous
than upload's filename→tmux risk, so it is hardened in depth. The browser is
strictly **read-only**.

1. **Realpath jail (`resolveJailed`) — the primary defense.** Every client
   `?path` is rejected if absolute or containing a NUL, then
   `path.resolve(realRoot, rel)` collapses `..`, and `realpath` on the
   resolved candidate resolves symlinks. The result must equal `realRoot` or
   start with `realRoot + path.sep` (the `+ sep` guard defeats the
   `/proj` vs `/proj-evil` prefix trap). A symlink pointing outside the jail
   resolves outside `realRoot` and is rejected — both on read and in listings.
   For a path that is not there, the place it would lead to is checked first
   (`landing`): outside, the answer is 403 whether or not such a file exists.
2. **Secret deny-list (`isDenied`)** — names blocked regardless of how they're
   reached, matched per path segment, case-insensitively: `.git`, `.env`,
   `.env.*`, `.ssh`, `.aws`, `.gnupg`, `.npmrc`, `.netrc`, `.pgpass`,
   `.git-credentials`, `id_rsa*`/`id_dsa*`/`id_ecdsa*`/`id_ed25519*`, `*.pem`,
   `*.key`, cloud and tool logins (`.kube`, `.config/gh`, `.docker/config.json`, …),
   the agents' own (`.claude/.credentials.json`, `.codex/auth.json`, …), shell
   histories (`.*_history`), plus anything under `~/.uptelier`, `~/.ssh`,
   `~/.gnupg`, `~/.aws`. The full list is `DEFAULT_DENY` in `lib/filebrowser.js`.
   A glob with a `/` names consecutive folders (`.config/gh`).
   Extend via `FILEBROWSER_DENY`. Applied in listings AND re-checked on every
   raw read. Paths are compared as the disk spells them (native `realpath`), so
   letter case and Windows short names don't get around it.
3. **No HTML/SVG execution** — text/code (including `.html`/`.svg`) is always
   served as `text/plain; charset=utf-8` or as bytes, never `image/svg+xml` or
   `text/html`, so nothing executes in the dashboard origin. `X-Content-Type-Options:
   nosniff` is always sent; files without an inline view are forced to
   `Content-Disposition: attachment`. Everything for a viewer goes out as
   `application/octet-stream`, which no browser opens or runs, and is parsed to
   plain data by JS. An SVG is only ever drawn through `<img>`, where its scripts
   are dead; HTML inside Markdown, notebooks and Office files is sanitised.
4. **Size caps** — text inline is capped at `FILEBROWSER_INLINE_MAX` (1 MiB),
   images at `FILEBROWSER_IMAGE_MAX` (25 MiB), models at `FILEBROWSER_MODEL_MAX`
   (50 MiB), KiCad at `FILEBROWSER_ECAD_MAX` (20 MiB), every other viewer at
   `FILEBROWSER_VIEW_MAX` (100 MiB; audio and video stream by range); over the cap the server
   returns 413 and the client falls back to Download. Listings are capped at `FILEBROWSER_LIST_MAX` (2000) entries,
   flagged via `truncated`.
5. **No shell** — every subprocess (`tmux`, and `git` for root discovery and the
   review surface) is spawned via `execFile` with an argument array,
   never a shell string, so file/branch names can't inject. `git` only ever runs
   read-only subcommands (`worktree list`, `rev-parse`, `symbolic-ref`, `status`,
   `diff`, `ls-files` for the project index, `config --get-regexp`), always with `--no-optional-locks` so not even the index stat-cache is
   rewritten. `?path` and `?root` lengths are each capped at 4096; `?root` is
   additionally constrained to the server-computed allowlist (see Worktree roots)
   — it is never used as a jail root on the client's word.
6. **Git review specifics** (see [Git review](#git-review-changed-files--per-file-diff)):
   `.git` stays deny-listed, so the repository database is read by `git` and never
   through the file-browser primitives; the diff path is jailed lexically (no
   `..`, never absolute) and passed as a `:(literal)` pathspec so pathspec magic
   (`:(top)`, globs) cannot widen it; the one filesystem read it does perform
   (`?untracked=1`) takes the full realpath jail; and denied paths are refused by
   *both* endpoints, so a changed secret is never even named. A path that is a
   folder is refused: git would diff everything below it. git is started so that
   it runs no program the repository names (`lib/git-safe.js`). It runs off the event
   loop and gives up after 15 s (504) instead of holding up the terminals.
7. **HTML preview** (`lib/preview.js`) — the one route that lets a page run, in
   an opaque sandboxed origin. Its token covers the page's git repository, or
   else only the page's own folder; for a page lying directly in `$HOME`, only
   the CSS, scripts, images and fonts beside it. A token lasts 12 hours, and no
   file over 50 MiB is served. Dotfiles beside the page are never served. A
   CSP limits it to its own files plus the common library CDNs (scripts, styles,
   fonts). It is always shown in a frame, also in a tab of its own
   (`public/preview-tab.html`), so that it can't navigate elsewhere with what it
   read. The remaining gaps are in [security.md](security.md). `POST /api/preview` with
   `{"network": true}`, or `UPTELIER_PREVIEW_NETWORK=1`, lifts the network limit.
8. **One file outside the root** (`Grants` in `lib/file-refs.js`). An agent often
   writes to `/tmp`. When a link names such a file, the page shows its full path
   and asks; the yes (`POST /api/outside`) becomes a random token that stands for
   that one real file, in that window (its `uid`; numbers are used again). `/raw`, `/stat` and the preview take it as
   `root`; listings and git refuse it. The real path is looked up again at every
   read and must still be the same, and the deny-list applies. See security.md.

## Links to files

`GET/POST /api/resolve` finds what a name in a message means (`lib/file-refs.js`):

1. an absolute path as it is; a relative one in the folder of the message
   (transcript entries carry it), then in the terminal's live folder;
2. the window's roots: its folder's repository, the agent's worktree, the others;
3. folders of the files and `cd`s in the tool calls of that turn;
4. the end of the path in the whole project (`lib/project-index.js`): git's list
   plus a bounded walk, at most 300,000 entries, read again when a name is
   missing. Copies in `vendor`, `coverage` and dot folders count only when there
   is nothing else, `node_modules` never; one in a build folder (`build`, `dist`,
   `out`) counts, as it may be the export that was meant.

The first step with a hit decides, except that a file of that name which the
turn's tool calls worked on is always a second possibility: "I updated
README.md" after an edit of `hw/README.md`. For what a command printed, the
folders it names itself (`own`: `cd docs && ls`) are one too. Several
possibilities are returned as `choices`, never guessed. `…/docs/a.md`, which an
agent shortened, goes straight to step 4. POST answers for many paths at once, without waiting
for the index: `pending` means "ask again".

The client finds candidates (`findPaths`, `findLonger`, `linkTarget` in
`public/chat-view.js`), generous but few, and `public/file-links.js` asks about
those near the screen and marks what exists. The list of extensions there is
compared with `lib/viewer-types.js` and `lib/filebrowser.js` by
`lib/links.test.js`.

## Config knobs (env)

| Variable | Default | Description |
|---|---|---|
| `FILEBROWSER_ENABLED` | `1` | Set `0` to disable all routes of the file browser, git review, links and page previews included (503) |
| `FILEBROWSER_INLINE_MAX` | `1048576` (1 MiB) | Text inline-view cap; larger → 413 / download |
| `FILEBROWSER_IMAGE_MAX` | `26214400` (25 MiB) | Image lightbox cap; larger → download only |
| `FILEBROWSER_MODEL_MAX` | `52428800` (50 MiB) | 3D model viewer cap (`.stl`/`.obj`/`.ply`/`.3mf`/`.glb`/`.gltf`); larger → download only |
| `FILEBROWSER_ECAD_MAX` | `20971520` (20 MiB) | KiCad viewer cap (`.kicad_pcb`/`.kicad_sch`/`.kicad_pro`/`.kicad_wks`); larger → download only |
| `FILEBROWSER_VIEW_MAX` | `104857600` (100 MiB) | Cap of every other viewer; media streams and has none |
| `FILEBROWSER_LIST_MAX` | `2000` | Max directory entries per listing, and changed files in git review |
| `FILEBROWSER_DENY` | (empty) | Extra deny-list globs (CSV), merged with built-ins |
| `UPTELIER_PREVIEW_NETWORK` | `0` | `1` lets previewed HTML pages load from and send to any address |
| `FILEBROWSER_WORKTREES` | `1` | Offer the repo's git worktrees as extra roots; `0` confines to the terminal cwd |
| `FILEBROWSER_GIT` | `1` | Git review surface; `0` makes `/api/git/*` return `503` and the client hides the button |
| `FILEBROWSER_DIFF_MAX` | `1048576` (1 MiB) | Per-file diff byte cap; over it the diff is clipped on a line boundary and flagged `truncated` |

## Testing

`e2e/viewers-e2e.js` (`npm run e2e:viewers`) opens one file of every kind the way
a person does, and checks that something is drawn, that a new version on disk
appears with the view kept, that damaged files say so, and that Ask reaches a
stand-in agent and never a shell. Any page error, console error or request
blocked by the content policy fails it. It runs its own server in a temp folder.
Two more parts: `--only=headers` opens every view, sheet and overlay on eight
screen sizes with long names and large text, and fails when a control of a header
is off the screen, covered, too small or behind sideways scrolling. A new surface
has to be added to its list. `--only=ends` opens files that are missing, refused
or outside, over connections that hold, stall, break or crawl.

`scripts/e2e.js` → `runFileBrowserTests()` creates a throwaway tmux window
rooted at a fixture dir (with `a.txt`, `img.png`, `model.stl`, `icon.svg`,
`big.txt`, one generated model fixture per supported 3D format plus the
unsupported-format probes, a subdir, `.env`, `.ssh/id_rsa`, and an `evil → /etc`
symlink) and asserts:

- **Listing:** correct kinds/types; `.env`, `.ssh`, and the escaping symlink are
  hidden; `parent === null` at root; `root` equals the window cwd.
- **Path traversal (security-critical):** `?path=../../../../etc/passwd` → 403,
  `?path=/etc/passwd` (absolute) → 400.
- **Symlink escape:** `?path=evil/passwd` (link to `/etc`) → 403.
- **Secret deny-list:** `?path=.env` and `?path=.ssh/id_rsa` → 403.
- **Raw image:** `image/png` content-type + `nosniff`.
- **SVG safety:** served as bytes, never `image/svg+xml`.
- **Model inline (every format):** each of `.stl`/`.obj`/`.ply`/`.3mf`/`.glb`/
  `.gltf` served as bytes, not `attachment`, `nosniff`, bytes
  round-trip — so the viewer can `fetch()` it; `&download=1` flips to
  `octet-stream` + attachment. `?view=1` (the overlay's Source button) also serves
  a model's bytes to the text/hex viewer. Classification is asserted from both
  sides: `.mtl` stays `text`, `.step`/`.iges` go to the CAD viewer, and
  `.amf`/`.fbx` stay `other`.
- **3D viewer geometry (browser, per format):** the lazily imported
  `modelviewer.js` loads and exports `mount()` + `parseModel()` (proves the
  importmap resolves `three` + addons), advertises exactly the six formats
  `lib/viewer-types.js` routes to it, and **parses a real generated unit-cube fixture per
  format** — asserting a 1×1×1 bounding box and the expected vertex count, since
  the failure that matters here is a canvas that silently comes up empty. The
  fixtures are built in `scripts/e2e.js` (including a store-only ZIP writer for
  the `.3mf` and a hand-assembled GLB container) rather than committed as
  unreviewable binaries. The three refusals are asserted on their *messages*: an
  external-reference `.gltf` names the `.bin`, a Draco `.glb` names Draco, and a
  `.step` names the extension. The geometry assertions use `parseModel()` and are
  GPU-free; a separate `mount()` assertion covers the renderer, the canvas and
  `dispose()`, and reports a skip rather than a failure where headless has no
  WebGL at all.
- **Size cap:** `big.txt` inline → 413, `&download=1` → 200.
- **Validation:** bad session / bad index → 400.

`scripts/e2e.js` → `runGitReviewTests()` does the same for the git surface,
against a throwaway repo fixture in a known dirty state (modified, deleted,
staged-renamed, staged-added, untracked, binary, a whole new directory, a path
with a space, a ~2.4 MiB diff, plus `.env` / `*.key` / an escaping symlink) and
asserts:

- **Status:** `repo`/`branch`/`head`, the status word per file, `+`/`−` counts, the
  rename's `oldPath` (and that the origin isn't *also* listed), `staged` /
  `untracked` / `binary` / `isDir` flags.
- **Deny-list:** `.env` and `server.key` are neither listed nor diffable (403) —
  "it changed" would already be a leak.
- **`.git`:** `?path=.git/config` and `.git/HEAD` → 403 on the diff route, and
  listing `.git` is still 403.
- **Diff:** the expected hunk header and typed, marker-free lines for a modified
  file; a **deleted** file (the case realpath jailing cannot serve); an
  **untracked** file via `--no-index`; a **rename** paired via `?old=` (and that
  without `?old` the same file reads as an addition); a path with a space matching
  exactly one file; a binary file flagged with no hunks.
- **Oversized diff:** 200 (not 413) with `truncated: true`, leading hunks intact,
  and the last line complete — truncation lands on a line boundary.
- **Jail:** `:(top)…` and `*.txt` pathspecs match nothing, `../../etc/passwd` →
  403, `/etc/passwd` → 400, missing `?path` → 400, `?old` jailed the same way,
  an untracked symlink to `/etc/passwd` → 403, a `?root` outside the allowlist →
  403 on both endpoints, bad session/index → 400.
- **Read-only:** the index and working tree are exactly as the fixture left them
  after the whole suite.
- **Renderers (in the browser):** `renderDiff`/`renderGitList` fed
  `<img src=x onerror=…>` diff text and a `we"ird<img>.txt` filename create zero
  elements and no `window.__pwned`; line classes, markers and gutter numbers are
  correct; rows meet the 44 px target; the Wrap button flips
  `.fb-diff-nowrap`; both overlays start hidden and the diff follows the list in
  the DOM.

`runViewerLandscapeTests()` covers the landscape exemption (#124): all viewer
overlays carry `data-landscape` and nothing else does (the grab overlay shares the
`.fb-overlay` shell but is a terminal surface), the body class tracks `hidden` in
both directions **including a Source viewer→viewer swap**, and — in an 844×390
viewport — an open viewer takes the rotate cover's computed `display` from `flex`
to `none` and closing restores it. Where the run can't emulate
`(pointer: coarse)` it asserts the rule source instead, the same fallback the
keybar-cap test uses. The manifest's `orientation: "any"` and the
lock/unlock pairing are asserted structurally, since `screen.orientation.lock()`
does not exist in the harness browser.

**Unit (`npm test`, `lib/worktrees.test.js`):** `parseWorktreePorcelain` across
main/linked/detached/bare/prunable records, and `isAllowed` — the realpath
membership gate — confirming `..` that resolves *into* an allowed root passes
while a name-prefix sibling (`/proj` vs `/proj-evil`) and non-existent paths are
rejected; and who owns a worktree: the hook before `/proc` before the cache, with
their time limits.

**Unit (`npm test`, `lib/gitreview.test.js`):** the porcelain/numstat/unified-diff
parsers (renames and copies with their origin field, `RM` → renamed, `RD` →
deleted, collapsed untracked dirs, unmerged states, verbatim paths with spaces /
quotes / tabs / unicode, binary numstat, marker stripping, `\ No newline`, pure
renames with no `---`/`+++`, multi-file streams, truncated input, and content that
merely *looks* like a diff header); `truncateToLines` (byte-counted, line-aligned);
`checkRepoRelPath` and `toRootRelative` (the lexical jail and the root re-basing,
including the `sub` vs `sub-evil` trap); plus real-repo passes for subtree
scoping, the deny-list drop, an empty repo, a non-repo, and the read-only
guarantee (`.git/index` byte-identical after repeated calls).

**Manual (out of band):** over Tailscale on a phone, confirm the lightbox renders
and saves, an `.stl` and a `.glb` open in the 3D viewer and respond to
rotate/pinch/pan (the `.glb` with its own materials), a source file opens in the
viewer with working Copy-path, Source drops a `.obj` to the text viewer, and
Download pulls the `.stl` into a MCAD app.

## Out of scope / future

- **Git write operations** — staging, committing, discarding, amending, checking
  out. Deliberately omitted: the review surface added in #45 is read-only, and no
  endpoint exists that could mutate a repo (see
  [Git review](#git-review-changed-files--per-file-diff)).
- **Diff extras** — syntax highlighting inside a diff, side-by-side view,
  word-level intra-line highlighting, commit history / `git show <sha>`, and
  diffing against a branch other than `HEAD`. The structured hunk format the
  endpoint returns is designed to accept all of these without a wire change.
- **Compressed / multi-file glTF** — Draco, meshopt and KTX2 each need their own
  WASM decoder, and a `.gltf` with a sibling `.bin` needs `/raw` to serve a set of
  files rather than one. Both are refused with an explicit message today (see
  *Supported 3D formats*); supporting them means vendoring decoders or teaching
  the viewer to resolve siblings the way the KiCad viewer already does.
- **More mesh formats** (`.amf`, `.dae`, `.fbx`, `.3ds`) — one more vendored
  loader each; the per-format `FORMATS` table in `modelviewer.js` and `mesh` in
  `lib/viewer-types.js` are the only two places to touch.
- **Write operations** (rename/delete/upload-into-tree) — deliberately omitted;
  the browser is read-only.
- **Optional Filebrowser.org escape hatch** (off-by-default, proxied like ttyd)
  only if a true whole-filesystem need materializes.
