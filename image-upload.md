# Image upload — design

Status: draft. Not started.

## Why

Mobile users frequently want to share a screenshot, photo, or diagram with
the agent running in their tmux session. The Claude app's remote control
exposes this through a paperclip-style attachment picker; claude-dash
currently has no equivalent. Without it, a user on their phone has to
SSH/SCP the file to the host or paste a URL, both of which are friction
heavy on mobile.

Claude Code, Gemini CLI, and Copilot CLI all accept a local file path in
the prompt (e.g. `analyze /tmp/foo.png`), so the only thing claude-dash
needs to do is land the file on the host and put the path on the prompt
line — no image-protocol support (sixel/iTerm2) and no xterm.js changes
required.

## UX flow

1. User taps a 📎 button in the mobile keybar.
2. Native picker opens (camera + gallery on iOS/Android via
   `<input type="file" accept="image/*">`).
3. User selects/captures an image. The dashboard uploads it to the server
   over the existing same-origin connection.
4. Server saves the file to `~/.claude-dash/uploads/<timestamp>-<hash>.<ext>`
   and `tmux send-keys`-es the absolute path **followed by a trailing space**
   into the active pane *without* pressing Enter — leaves the cursor one space
   past the path so the user can type surrounding text ("review this:" +
   Enter) without a manual space first.
5. Toast on the dashboard shows the absolute path with a tap-to-copy
   affordance (the path is the actionable artifact, not the original
   filename). Failures (size, type, disk, pane busy) surface in the same
   toast.

## Architecture

### Server (`server.js`)

New endpoint:

```js
app.post('/api/upload/:session/:index', upload.single('file'), (req, res) => {
  const target = `${req.params.session}:${req.params.index}`;
  const finalPath = finalizeUpload(req.file);            // returns absolute path
  // Trailing space so the user can type more without a manual space first.
  execFile('tmux', ['send-keys', '-t', target, '-l', finalPath + ' '], (err) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ path: finalPath, name: path.basename(finalPath) });
  });
});
```

**Dependency decision:** use `multer` for v1 — it's the canonical Express
upload middleware, ~250KB, well-maintained, and gives us file size limits
and MIME filtering for free via `fileFilter`. The alternative (`busboy`
directly) is ~30 lines of code and zero deps but reinvents the same
machinery; not worth the maintenance for v1.

**Storage path:** point multer's `dest` directly at `UPLOAD_DIR` (not the
OS temp dir) with multer's default `.tmp`-style filename. On `fileFilter`
rejection or write error, multer cleans up the partial file. This avoids
an `EXDEV` failure mode that bites in practice: on most Linux distros
`/tmp` is tmpfs and `~/.claude-dash` is on disk, so `fs.rename` between
them throws `EXDEV` and silently breaks the rename-after-validate pattern.
Keeping everything on one filesystem sidesteps it.

**Pane-state caveat:** if the agent is mid-response (not at a prompt),
`send-keys` enqueues into the pane's input buffer and the path may land
in the wrong place when the prompt eventually accepts input. v1 ships
without a check and documents the foot-gun (toast: "Pane may be busy —
the path is queued"). A future v2 can gate on `tmux display -p
'#{pane_in_mode}'` + a heuristic on the last line of `capture-pane`.

**Lifecycle:** the file is *not* deleted after send-keys; the agent reads
it lazily. Cleanup is decoupled (see below).

Config knobs (env):

| Variable | Default | Description |
|---|---|---|
| `UPLOAD_DIR` | `~/.claude-dash/uploads` | Where images land |
| `UPLOAD_MAX_BYTES` | `10485760` (10 MB) | Reject larger files at 413 |
| `UPLOAD_RETENTION_DAYS` | `7` | Cleanup threshold |
| `UPLOAD_ALLOWED_TYPES` | `image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif` | MIME allowlist |

**HEIC/HEIF inclusion:** iPhones default to HEIC, and the file picker
hands them through with that MIME type. Claude Code, Gemini CLI, and
Copilot CLI all accept HEIC (or transcode internally), so the safest
behavior is to land the file unmodified and let the agent handle it.
Transcoding server-side would require `sharp` (+native libvips), which
balloons the install footprint and adds a moving part for no benefit
unless we discover an agent that chokes on HEIC.

### Cleanup

Two options, pick one:

1. **Lazy sweep on server start + every 6h** — `setInterval` that scans
   `UPLOAD_DIR`, deletes anything older than `UPLOAD_RETENTION_DAYS`. ~15
   lines of code, no external deps. **Recommended for v1.**
2. **systemd timer / launchd plist** — cleaner separation but adds another
   service file to install. Not worth it for this scale.

### Client (`public/index.html`)

Add to the mobile keybar (row 2 or row 3, next to `⋯`):

```html
<input type="file" id="upload-input" accept="image/*" hidden>
<button class="key-btn" id="upload-btn" aria-label="Attach image">📎</button>
```

```js
uploadBtn.addEventListener('click', () => uploadInput.click());
uploadInput.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  const res = await fetch(`/api/upload/${currentSession}/${currentIndex}`, {
    method: 'POST', body: fd,
  });
  const body = await res.json();
  if (res.ok) {
    // Show the path (the actionable artifact) with tap-to-copy.
    toast(body.path, { action: 'copy', value: body.path });
  } else {
    toast(`Upload failed: ${body.error}`, 'error');
  }
  uploadInput.value = '';  // allow re-selecting the same file
});
```

The existing toast helper (used for keybar errors) is reused; no new UI
surface beyond the button.

### Bash helper (optional)

If users want to attach the file path from a desktop terminal too, expose
`dash-upload <file>` in `bashrc.example` that POSTs to `/api/upload/...`
using the host's `claude-hub` session by default. Cuts SCP-then-paste in
half for desktop workflows. Not required for v1.

## Security

The big risk is path/key injection via filename. `tmux send-keys`
*without* `-l` will interpret tokens like `Enter`, `C-c`, or `Escape` as
key presses, so a malicious filename could submit a prompt or break out
of the buffer. Mitigations:

1. **Always use `send-keys -l`** for the path — pure literal mode, no
   interpretation. This is the primary defense.
2. **Rename uploaded files** before send-keys: `<timestamp>-<6-hex>.<ext>`
   where `ext` is derived from the validated MIME type, not the
   client-supplied filename. The client's original filename is preserved
   only in the toast for display.
3. **MIME allowlist** rejects non-image uploads at the multer layer
   (`fileFilter` callback). Magic-byte sniffing is overkill for v1 —
   we're not executing the files, just handing the path to the agent.
4. **Size cap** at 10 MB default to avoid disk exhaustion. Configurable.
5. **Auth** — claude-dash today has no auth (relies on Tailscale for
   network-level access control). Upload inherits that posture; if/when
   we add auth, the upload endpoint goes behind the same middleware.

**EXIF / privacy decision:** uploads are saved as-is, with original
EXIF intact (GPS coordinates, device model, timestamps). Rationale: the
user explicitly chose to share the image with an agent that will likely
send it to a third party (Anthropic/Google/GitHub); stripping EXIF
silently would be paternalistic and might surprise users who actually
want location metadata available. If a user wants EXIF stripped, they
should strip it before upload (or we add a `STRIP_EXIF` env flag
later). Document this in the README so the choice is visible.

## Open questions

- Should the dashboard insert surrounding prompt text (e.g., "review
  this image: <path>") or just the bare path? Bare path keeps the user
  in control; smart-insert is convenient but presumptuous. Lean bare.
- Multi-file selection: nice-to-have, trivial server-side (loop the
  send-keys), but not all agents handle multiple paths on one prompt
  line equally. Defer to v2.
- Drag-and-drop on desktop: free with the file input but not signaled
  in the UI. Could add a visible dropzone on the session view for
  desktop users. Defer.
- Image preview in the toast: tempting but adds CSS/HTML complexity and
  loads the image again client-side. Defer.

## Testing

- **Happy path** (`scripts/e2e.js`): POST a fixture PNG to
  `/api/upload/claude-hub/0`, assert (a) 200 response with a path,
  (b) file exists at that path, (c) `tmux capture-pane -p` shows the
  path followed by a trailing space on the prompt line.
- **Adversarial filename** (security-critical): POST a fixture with
  filename `"; tmux kill-session #'\nEnter\nC-c.png` and confirm
  (a) the saved filename is `<timestamp>-<hex>.png` (client name
  discarded), (b) `capture-pane` contains *only* the literal sanitized
  path on the prompt line — no extra newlines, no `Enter` interpreted,
  no `^C` interpreted, (c) the session is still alive after the request.
- **MIME rejection:** POST a `text/plain` body with `.png` extension,
  assert 415 and no file written to `UPLOAD_DIR`.
- **HEIC round-trip:** POST a fixture HEIC, assert it lands unchanged
  (byte-for-byte identical to fixture) and `send-keys` fires.
- **EXDEV regression:** mount `/tmp` as tmpfs in CI (or use a Docker
  layer), upload a file, confirm no `EXDEV` error.
- **Manual:** take a photo on a phone over Tailscale, confirm
  round-trip in under 5s on a typical home connection.
- **Cleanup:** touch a fake file with mtime 8 days old in `UPLOAD_DIR`,
  restart server, confirm it's gone.

## Out of scope

- In-terminal image rendering (sixel/iTerm2 protocol). Agents already
  render their own responses; we only need *input* upload.
- Paste-from-clipboard. iOS Safari doesn't expose paste of clipboard
  images cleanly, and Android support is uneven. The file input
  (which includes "Take photo" on mobile) covers the common case.
- Cloud storage backends. Local disk is simpler and the files are
  agent-readable without any path translation.
