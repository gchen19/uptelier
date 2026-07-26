const express = require('express');
const path = require('path');
const http = require('http');
const httpProxy = require('http-proxy');
const crypto = require('crypto');
const multer = require('multer');
const { execFileSync } = require('child_process');
const os = require('os');
const fs = require('fs');

// Load .env file if present (simple key=value parser, no dependency).
// This MUST run before any ./lib require: getBackend() picks the multiplexer
// engine from HEARTHBAY_ENGINE at construction time — and worktrees.js
// constructs it at require time — so a loader placed after those lines makes
// every engine/binary variable in .env silently inert (the live-service bug:
// HEARTHBAY_ENGINE=zellij in .env still booted the tmux engine).
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (!process.env[key]) process.env[key] = val;
    }
  }
}

const { getBackend, PARK_WINDOW, SENTINEL_WINDOW } = require('./lib/terminal-backend');

// Hidden windows the engine keeps for bookkeeping — never shown to the client.
// PARK_WINDOW is the #89 bell-park; SENTINEL_WINDOW is the retired sentinel,
// still filtered in case one lingers from a pre-upgrade run.
const isHiddenWindow = (w) => w.name === PARK_WINDOW || w.name === SENTINEL_WINDOW;
const filebrowser = require('./lib/filebrowser');
const worktrees = require('./lib/worktrees');
const gitreview = require('./lib/gitreview');
const TtydManager = require('./lib/ttyd-manager');
const NativeTermManager = require('./lib/native-term');
const { WebSocketServer } = require('ws');
const PushManager = require('./lib/push-manager');
const netguard = require('./lib/netguard');
const tools = require('./lib/tools');

// The multiplexer engine, behind the TerminalBackend seam (#87). Every tmux
// invocation in this file funnels through `backend` so a second engine can be
// swapped in without touching the route handlers.
const backend = getBackend();

const zlib = require('zlib');

// Config from env with defaults
const PORT = parseInt(process.env.HEARTHBAY_PORT || '7682', 10);
// Network guard (see security.md). HEARTHBAY_HOST picks the bind interface
// ("tailscale" resolves the machine's Tailscale IPv4; throwing here is
// deliberate — systemd retries until tailscaled is up). The allowlist
// rejects requests whose Host/Origin doesn't name this machine, which is
// the DNS-rebinding defense; HEARTHBAY_ALLOWED_HOSTS adds extras (e.g. a
// reverse-proxy name) or "*" to disable. HEARTHBAY_REQUIRE_TS_USER gates
// every request on the identity header injected by `tailscale serve` —
// only meaningful with HEARTHBAY_HOST=127.0.0.1 behind that proxy.
const BIND_HOST = netguard.resolveBindHost(process.env.HEARTHBAY_HOST);
const ALLOWED_HOSTS = netguard.buildAllowedHosts(process.env.HEARTHBAY_ALLOWED_HOSTS);
const REQUIRED_TS_USER = (process.env.HEARTHBAY_REQUIRE_TS_USER || '').trim();
// ttyd is only required for the legacy ttyd backend. The default native backend
// needs no ttyd, so a missing binary must NOT take the server down (README and
// doctor.sh both treat ttyd as optional). Resolve it as required only when
// HEARTHBAY_TERM=ttyd; otherwise absence yields a null path and a warning.
const TTYD_REQUIRED = (process.env.HEARTHBAY_TERM || 'native').trim().toLowerCase() === 'ttyd';
const TTYD_PATH = process.env.TTYD_PATH || findBinary('ttyd', { required: TTYD_REQUIRED });
const SESSIONS = (process.env.TMUX_SESSIONS || 'claude-hub,claude-yolo-hub,gemini-hub,copilot-hub').split(',').map((s) => s.trim());
// Tool registry: id -> launch command for a fresh window. The single source of
// truth for what "start a tool" means. Operators extend/override it via the
// HEARTHBAY_TOOLS JSON env (see lib/tools.js); a malformed value warns and
// falls back to defaults rather than taking the server down.
let TOOL_REGISTRY;
try {
  TOOL_REGISTRY = tools.buildToolRegistry(process.env.HEARTHBAY_TOOLS);
} catch (err) {
  console.warn(`Tools: ${err.message}; using defaults`);
  TOOL_REGISTRY = tools.buildToolRegistry(null);
}
const TTYD_PORT_START = parseInt(process.env.TTYD_PORT_RANGE_START || '7690', 10);
const TTYD_FONT_SIZE = parseInt(process.env.TTYD_FONT_SIZE || '14', 10);
// Terminal backend: 'native' (default, epic #49 — the first-party xterm.js +
// node-pty + WebSocket path) or 'ttyd' (the legacy proxied-iframe fallback).
// The cutover to native-by-default landed in the epic #49 Phase 3; ttyd stays
// as a one-env-var escape hatch (`HEARTHBAY_TERM=ttyd`) until the native path
// has soaked and the ttyd machinery is deleted. See mobile-strategy.md and
// .env.example.
const TERM_BACKEND = (process.env.HEARTHBAY_TERM || 'native').trim().toLowerCase();
// Working directory for sessions/windows started from the web app. Defaults to
// $HOME so behavior is unchanged unless an operator opts into a workspace dir.
// $HOME is unset on native Windows (it's %USERPROFILE%), so fall back to
// os.homedir() before the last-resort '/' — otherwise sessions spawn in '/',
// which isn't a valid cwd on Windows.
const SESSION_CWD =
  process.env.HEARTHBAY_SESSION_CWD || process.env.HOME || os.homedir() || '/';

// Image upload config. Defaults match image-upload.md spec.
const UPLOAD_DIR = process.env.UPLOAD_DIR
  || path.join(os.homedir(), '.hearthbay', 'uploads');
const UPLOAD_MAX_BYTES = parseInt(process.env.UPLOAD_MAX_BYTES || '10485760', 10);
const UPLOAD_RETENTION_DAYS = parseInt(process.env.UPLOAD_RETENTION_DAYS || '7', 10);
const UPLOAD_ALLOWED_TYPES = (
  process.env.UPLOAD_ALLOWED_TYPES
  || 'image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif'
).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

// File browser config. Lets you retrieve/view files an agent generates in its
// working directory (pane_current_path) from your phone. Read-only and jailed
// to that subtree — see file-browser.md. Set FILEBROWSER_ENABLED=0 to disable.
const FILEBROWSER_ENABLED = (process.env.FILEBROWSER_ENABLED || '1') !== '0';
const FILEBROWSER_INLINE_MAX = parseInt(process.env.FILEBROWSER_INLINE_MAX || '1048576', 10); // 1 MiB text
const FILEBROWSER_IMAGE_MAX = parseInt(process.env.FILEBROWSER_IMAGE_MAX || '26214400', 10); // 25 MiB image
// Every kind:'model' format shares this cap (.stl/.obj/.ply/.3mf/.glb/.gltf) —
// the ceiling is what the phone can parse and hold in GPU memory, which doesn't
// vary meaningfully by container.
const FILEBROWSER_MODEL_MAX = parseInt(process.env.FILEBROWSER_MODEL_MAX || '52428800', 10); // 50 MiB 3D model
// KiCad board/schematic/project handed to the in-browser viewer. Its own cap
// rather than the 1 MiB text one: these are verbose s-expressions and a dense
// multi-layer board clears 1 MiB easily, while still being far smaller than a
// mesh — a filled copper pour is text, not geometry.
const FILEBROWSER_ECAD_MAX = parseInt(process.env.FILEBROWSER_ECAD_MAX || '20971520', 10); // 20 MiB KiCad
const FILEBROWSER_LIST_MAX = parseInt(process.env.FILEBROWSER_LIST_MAX || '2000', 10);
const FILEBROWSER_DENY = (process.env.FILEBROWSER_DENY || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const fbDenyConfig = filebrowser.buildDenyConfig(FILEBROWSER_DENY);
// Offer the repo's git worktrees as extra browsable roots (e.g. an agent's
// throwaway worktree). Set FILEBROWSER_WORKTREES=0 to confine the browser to
// the terminal's directory only.
const FILEBROWSER_WORKTREES = (process.env.FILEBROWSER_WORKTREES || '1') !== '0';
// Git review surface (#45): changed files + per-file diff for the selected root,
// so a worktree can be reviewed from a phone. Read-only, like everything else
// here. Set FILEBROWSER_GIT=0 to turn both endpoints off (503) — the client then
// hides the entry point.
const FILEBROWSER_GIT = (process.env.FILEBROWSER_GIT || '1') !== '0';
// Byte cap on one file's diff. Over it, the diff is cut on a line boundary and
// flagged `truncated` — a clipped diff still answers "what changed here", which
// an error would not. 1 MiB matches the text-viewer cap.
const FILEBROWSER_DIFF_MAX = parseInt(process.env.FILEBROWSER_DIFF_MAX || '1048576', 10);

// Debug mode. Off by default; staging turns it on via HEARTHBAY_DEBUG=1 in .env.
// Surfaced to the client through /api/hostname so debug-only UI (e.g. the
// terminal-open timing overlay) stays dormant in production. The client can also
// opt in per-device via ?debug=1 or localStorage, so this is the default, not a
// hard gate.
const DEBUG = (process.env.HEARTHBAY_DEBUG || '0') !== '0';

// Push notifications. Disabled by default so a fresh checkout doesn't
// silently start signing and sending pushes until the operator opts in.
// Toggle via PUSH_ENABLED=1 in .env once VAPID + subscriptions are tested.
const PUSH_ENABLED = (process.env.PUSH_ENABLED || '0') !== '0';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:hearthbay@localhost';
const PUSH_POLL_MS = parseInt(process.env.PUSH_POLL_MS || '5000', 10);
const pushManager = new PushManager({
  subject: VAPID_SUBJECT,
  enabled: PUSH_ENABLED,
});
try {
  pushManager.init();
} catch (err) {
  console.warn(`Push: init failed (${err.message}); endpoints will return 503`);
}

// Bell-transition detection. The dashboard's client-side bell display reads
// from /api/windows when someone is watching; push needs server-side
// observation so notifications fire whether anyone is looking or not.
//
// `lastBellState` is the in-memory baseline. On every tick we diff against
// the current snapshot and fire a push only on false→true transitions —
// a bell that stays flagged across ticks doesn't re-fire (the user hasn't
// cleared it; the agent is still waiting). When the user opens the window
// in tmux, the flag clears; if the agent rings again, we see another
// false→true and push again — which is what we want.
//
// `pushFirstRun` guard: on startup, every currently-flagged window would
// look like a fresh false→true transition (prev defaults to false). Skip
// pushes on tick 1, baseline state, then enable pushes from tick 2.
const lastBellState = new Map();
let pushFirstRun = true;
let pushPollInFlight = false;

// Map session name → notification title. Prefix-matched so `claude-yolo-hub`
// and `claude-hub` both resolve to "Claude is waiting".
function titleFor(session) {
  if (session.startsWith('claude')) return 'Claude is waiting';
  if (session.startsWith('gemini')) return 'Gemini needs attention';
  if (session.startsWith('copilot')) return 'Copilot needs attention';
  return 'Hearthbay';
}

async function pushPollTick() {
  if (pushPollInFlight) return;
  pushPollInFlight = true;
  try {
    let windows;
    try {
      windows = (await backend.listWindows(SESSIONS)).filter((w) => !isHiddenWindow(w));
    } catch (err) {
      console.warn(`Push poll: listWindows failed: ${err.message}`);
      return;
    }
    const hasSubs = pushManager.subscriptionCount() > 0;
    for (const w of windows) {
      const key = `${w.session}:${w.index}`;
      const prev = lastBellState.get(key) || false;
      if (w.hasBell && !prev && !pushFirstRun && hasSubs) {
        // Truncate body to 80 chars — long unicode window names can render
        // weirdly on a lock screen (see push.md security #5).
        const body = `${w.session}:${w.index} — ${w.name}`.slice(0, 80);
        console.log(`Push poll: bell transition ${key} (${w.name}); firing fanout`);
        pushManager.fanout({
          title: titleFor(w.session),
          body,
          tag: `bell-${w.session}-${w.index}`,
          data: { session: w.session, index: w.index },
        }, { session: w.session, index: w.index })
          .then((r) => console.log(`Push poll: fanout result ${JSON.stringify(r)}`))
          .catch((err) => console.warn(`Push poll: fanout failed: ${err.message}`));
      }
      lastBellState.set(key, w.hasBell);
    }
    // Drop entries for windows that have been killed since the last tick.
    const live = new Set(windows.map((w) => `${w.session}:${w.index}`));
    for (const k of lastBellState.keys()) {
      if (!live.has(k)) lastBellState.delete(k);
    }
    pushFirstRun = false;
  } finally {
    pushPollInFlight = false;
  }
}

// Map MIME type to canonical extension. Derived from the validated MIME, not
// the client filename — see security section in image-upload.md.
const MIME_TO_EXT = {
  'image/png':  'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif':  'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

// Ensure UPLOAD_DIR exists at startup. Recursive so the parent .hearthbay dir
// is created too. Failure is logged but non-fatal: the rest of the dashboard
// (terminals, keybar, bell alerts) keeps working; the upload endpoint returns
// 503 until the dir is writable.
let uploadsEnabled = true;
try {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
} catch (err) {
  uploadsEnabled = false;
  console.warn(`Uploads disabled — could not create UPLOAD_DIR ${UPLOAD_DIR}: ${err.message}`);
}

// Multer storage points directly at UPLOAD_DIR (not /tmp) to avoid EXDEV when
// /tmp is tmpfs and ~/.hearthbay is on disk. Keeps the entire write on one
// filesystem — see image-upload.md "Storage path".
const uploadStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    // Temporary name — finalized after the fileFilter has accepted the MIME
    // and we know the extension. Hex avoids any client-supplied bytes.
    const tmp = `tmp-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    cb(null, tmp);
  },
});

const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: UPLOAD_MAX_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    const mime = (file.mimetype || '').toLowerCase();
    if (!UPLOAD_ALLOWED_TYPES.includes(mime)) {
      // Tag the error so the route handler can return 415 cleanly.
      const err = new Error(`Unsupported MIME type: ${mime || '(none)'}`);
      err.code = 'UNSUPPORTED_MIME';
      err.status = 415;
      return cb(err);
    }
    cb(null, true);
  },
});

// Periodic cleanup: delete files older than UPLOAD_RETENTION_DAYS. Runs at
// boot and every 6h thereafter. Errors are logged but never throw.
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
function cleanupOldUploads() {
  const cutoff = Date.now() - UPLOAD_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  fs.readdir(UPLOAD_DIR, (err, entries) => {
    if (err) {
      console.error(`Upload cleanup: readdir failed: ${err.message}`);
      return;
    }
    for (const name of entries) {
      const full = path.join(UPLOAD_DIR, name);
      fs.stat(full, (statErr, st) => {
        if (statErr || !st.isFile()) return;
        if (st.mtimeMs < cutoff) {
          fs.unlink(full, (unlinkErr) => {
            if (unlinkErr) console.error(`Upload cleanup: unlink ${full}: ${unlinkErr.message}`);
          });
        }
      });
    }
  });
}

// Load touch-scroll.js once at startup; injected into ttyd HTML responses by the proxy.
const TOUCH_SCROLL_JS = fs.readFileSync(path.join(__dirname, 'touch-scroll.js'), 'utf8');
const TOUCH_SCROLL_SCRIPT = `<script>${TOUCH_SCROLL_JS}</script>`;

// terminal-theme.js: lets the parent dashboard recolor the xterm surface to
// match the selected hearthbay theme. Injected the same way. See terminal-theming.md.
const TERMINAL_THEME_JS = fs.readFileSync(path.join(__dirname, 'terminal-theme.js'), 'utf8');
const TERMINAL_THEME_SCRIPT = `<script>${TERMINAL_THEME_JS}</script>`;

// Expose the server debug flag to the injected iframe scripts so the
// soft-keyboard debug echo (touch-scroll.js, soft-keyboard-debug.md Fixture 2)
// stays off in production. Set HEARTHBAY_DEBUG=1 to enable on staging.
const DEBUG_FLAG_SCRIPT = `<script>window.__hbDebug=${DEBUG ? 'true' : 'false'};</script>`;

// Combined blob injected before </body> of the ttyd client page.
const INJECTED_SCRIPTS = DEBUG_FLAG_SCRIPT + TOUCH_SCROLL_SCRIPT + TERMINAL_THEME_SCRIPT;

// ttyd inlines its whole client (xterm.js) as one ~694KB <script>, identical
// across every port/session. Re-downloading it over the (often slow tunnel)
// link on every terminal open is the dominant open cost. We extract it, serve
// it once at a content-addressed immutable URL, and rewrite each terminal page
// to reference it — so it downloads a single time and is then served from the
// browser cache on every subsequent open (any window). hash -> {raw, gz}.
const ttydBundleCache = new Map();
const TTYD_BUNDLE_RE = /<script type="text\/javascript">([\s\S]*?)<\/script>/;

function findBinary(name, { required = true } = {}) {
  try {
    return execFileSync('which', [name], { encoding: 'utf8' }).trim();
  } catch {
    if (required) {
      console.error(`Could not find ${name} in PATH`);
      process.exit(1);
    }
    console.warn(`Optional binary '${name}' not found in PATH — only needed for HEARTHBAY_TERM=ttyd; continuing.`);
    return null;
  }
}

const manager = new TtydManager({
  ttydPath: TTYD_PATH,
  portRangeStart: TTYD_PORT_START,
  fontSize: TTYD_FONT_SIZE,
});

// First-party terminal bridge (HEARTHBAY_TERM=native). Instantiated regardless
// of the flag (cheap), but only fed connections when the upgrade handler routes
// the native WebSocket path to it. noServer:true — we do the protocol upgrade
// ourselves in server.on('upgrade') so netguard runs first, same as the ttyd
// proxy path.
const nativeTerm = new NativeTermManager({ backend, sessionCwd: SESSION_CWD });
const nativeWss = new WebSocketServer({ noServer: true });

const bellWatcher = backend.bellSource(SESSIONS);
bellWatcher.start();

// selfHandleResponse lets us buffer/modify the ttyd HTML response before
// forwarding it to the client. Non-HTML responses are passed through unchanged.
const proxy = httpProxy.createProxyServer({ ws: true, selfHandleResponse: true });
proxy.on('error', (err, req, res) => {
  console.error('Proxy error:', err.message);
  if (res.writeHead) res.writeHead(502).end('ttyd not ready');
});

// Strip Accept-Encoding so ttyd serves uncompressed responses. Otherwise
// real browsers (which always send Accept-Encoding) receive gzipped HTML
// and the script-injection path below bails to pipe-through, leaving
// touch-scroll.js absent from the iframe. Localhost link, so the cost
// is trivial.
proxy.on('proxyReq', (proxyReq) => {
  proxyReq.removeHeader('accept-encoding');
});

// Intercept ttyd responses: inject our client scripts (touch-scroll.js +
// terminal-theme.js) into the root HTML page. Everything else (xterm.js
// bundles, fonts, websocket upgrades, etc.) is gated out by the Content-Type
// check and streamed through untouched.
proxy.on('proxyRes', (proxyRes, req, res) => {
  const contentType = proxyRes.headers['content-type'] || '';
  const isHtml = contentType.toLowerCase().includes('text/html');

  // Non-HTML (xterm bundles, fonts, …) and already-encoded responses stream
  // through untouched — we only rewrite the HTML page.
  if (!isHtml || proxyRes.headers['content-encoding']) {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res);
    return;
  }

  // HTML: buffer so we can (a) externalize ttyd's giant inlined bundle to a
  // cached immutable URL and (b) inject our client scripts. The page would
  // otherwise reach the client uncompressed (~700KB) on every open because we
  // strip Accept-Encoding upstream to inject — so we gzip it ourselves too.
  const chunks = [];
  proxyRes.on('data', (chunk) => chunks.push(chunk));
  proxyRes.on('end', () => {
    let body = Buffer.concat(chunks).toString('utf8');

    // Externalize the ~694KB bundle to a content-addressed immutable URL.
    const m = body.match(TTYD_BUNDLE_RE);
    if (m && m[1].length > 100000) {
      const hash = crypto.createHash('sha256').update(m[1]).digest('hex').slice(0, 16);
      if (!ttydBundleCache.has(hash)) {
        const raw = Buffer.from(m[1], 'utf8');
        ttydBundleCache.set(hash, { raw, gz: zlib.gzipSync(raw) });
      }
      body = body.replace(m[0], `<script src="/__ttyd_bundle__/${hash}" type="text/javascript"></script>`);
    }

    body = body.includes('</body>')
      ? body.replace('</body>', INJECTED_SCRIPTS + '</body>')
      : body + INJECTED_SCRIPTS;
    let out = Buffer.from(body, 'utf8');

    const headers = Object.assign({}, proxyRes.headers);
    delete headers['content-length']; delete headers['Content-Length'];
    delete headers['content-encoding']; delete headers['Content-Encoding'];
    headers['vary'] = 'Accept-Encoding';
    if (String(req.headers['accept-encoding'] || '').includes('gzip')) {
      out = zlib.gzipSync(out);
      headers['content-encoding'] = 'gzip';
    }
    headers['content-length'] = out.length;
    res.writeHead(proxyRes.statusCode, headers);
    res.end(out);
  });
  proxyRes.on('error', (err) => {
    console.error('Proxy response error:', err.message);
    res.end();
  });
});

const app = express();
// Host/Origin validation first so everything — static assets, /api, the
// /term ttyd proxy — sits behind it.
app.use(netguard.expressGuard(ALLOWED_HOSTS, REQUIRED_TS_USER));
// 256kb (vs the 100kb default) leaves headroom above the /api/paste text cap
// (MAX_PASTE_LEN, 100KB) so a full grabbed prompt isn't rejected by the body
// parser before our own length check returns a clean 400. Other routes keep
// their own stricter length validation, so the larger ceiling doesn't loosen them.
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Validate session name against configured sessions
function validateSession(session) {
  return SESSIONS.includes(session);
}

// Validate window index is a non-negative integer
function validateIndex(index) {
  const n = parseInt(index, 10);
  return !isNaN(n) && n >= 0 && String(n) === String(index);
}

// Resolve a window's live working directory (the file-browser jail root). Read
// from tmux per request so the root is never trusted from the client.
function paneCwd(session, index, cb) {
  backend.paneCwd(session, index).then((dir) => cb(null, dir), (err) => cb(err));
}

// Shared preamble for the file-browser routes, part 1: gate on
// FILEBROWSER_ENABLED, validate session/index, cap the ?path / ?root lengths,
// derive the jail root from tmux, and validate a non-default ?root against the
// freshly recomputed allowlist. Hands the trusted root to fn.
//
// Split out from withJail because the git-review routes (#45) need the root
// gating but NOT the realpath jailing of ?path: the files a review most needs to
// show — deleted and renamed-away ones — have no inode left to realpath. They
// jail their path lexically instead (gitreview.checkRepoRelPath) and hand it to
// git as a `:(literal)` pathspec, never to fs.
function withJailRoot(req, res, fn) {
  if (!FILEBROWSER_ENABLED) {
    return res.status(503).json({ error: 'File browser disabled' });
  }
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  const rel = req.query.path != null ? String(req.query.path) : '';
  if (rel.length > 4096) return res.status(400).json({ error: 'Path too long' });
  const requestedRoot = req.query.root != null ? String(req.query.root) : '';
  if (requestedRoot.length > 4096) return res.status(400).json({ error: 'Root too long' });
  paneCwd(session, index, (err, paneRoot) => {
    if (err) return res.status(404).json({ error: 'Working directory not found' });
    let root = paneRoot;
    // A non-default root must be one this window is allowed to browse — its
    // live pane cwd or one of the repo's git worktrees. The allowlist is
    // recomputed here from the live paneRoot so a client can never widen the
    // jail by supplying an arbitrary path.
    if (requestedRoot && requestedRoot !== paneRoot) {
      if (!worktrees.isAllowedRoot(requestedRoot, paneRoot,
        { gitEnabled: FILEBROWSER_WORKTREES, denyConfig: fbDenyConfig })) {
        return res.status(403).json({ error: 'Invalid root' });
      }
      root = requestedRoot;
    }
    fn(root, rel);
  });
}

// Part 2: everything above, plus the realpath jail on ?path and the deny-list,
// then hand the safe absolute path + root to fn. Errors thrown by the jail carry
// .status (400/403/404) and are mapped straight to the response.
function withJail(req, res, fn) {
  withJailRoot(req, res, (root, rel) => {
    let abs;
    try {
      abs = filebrowser.resolveJailed(root, rel);
    } catch (jailErr) {
      return res.status(jailErr.status || 400).json({ error: jailErr.message });
    }
    if (filebrowser.isDenied(abs, fbDenyConfig)) {
      return res.status(403).json({ error: 'Access denied' });
    }
    fn(abs, root);
  });
}

app.get('/api/hostname', (req, res) => {
  // defaultSession is the first monitored session. The client falls back to it
  // for the "+" button when no window exists yet to infer a target from —
  // otherwise a cold-start instance (e.g. staging) has nothing to seed from.
  // tools: the client-safe view of the tool registry (ids + labels, never the
  // commands) so the new-session modal can render one button per configured
  // tool instead of a hardcoded shell/claude pair.
  res.json({
    hostname: os.hostname(),
    defaultSession: SESSIONS[0],
    debug: DEBUG,
    backend: TERM_BACKEND,
    tools: tools.publicList(TOOL_REGISTRY),
  });
});

// Which terminal backend is active, so the client knows whether to allocate a
// ttyd port + iframe or open a first-party WebSocket. Included in /api/hostname
// too (fetched at startup), but exposed standalone for clarity/testing.
app.get('/api/term-info', (req, res) => {
  res.json({ backend: TERM_BACKEND });
});

// Serve ttyd's extracted client bundle, content-addressed + immutable. Populated
// lazily by the /term proxy when a terminal page is first rewritten, so it
// survives across windows/sessions and downloads only once per browser.
app.get('/__ttyd_bundle__/:hash', (req, res) => {
  const entry = ttydBundleCache.get(req.params.hash);
  if (!entry) return res.status(404).end();
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Vary', 'Accept-Encoding');
  if (String(req.headers['accept-encoding'] || '').includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    return res.end(entry.gz);
  }
  res.end(entry.raw);
});

// Push notifications. All four endpoints 503 when PUSH_ENABLED is off so
// the client can gracefully hide the subscribe banner.
function pushDisabled(res) {
  return res.status(503).json({ error: 'Push notifications disabled' });
}
app.get('/api/push/key', (req, res) => {
  if (!PUSH_ENABLED) return pushDisabled(res);
  const key = pushManager.getPublicKey();
  if (!key) return res.status(503).json({ error: 'Push not initialized' });
  res.json({ key });
});
app.post('/api/push/subscribe', (req, res) => {
  if (!PUSH_ENABLED) return pushDisabled(res);
  try {
    const result = pushManager.addSubscription(req.body, req.get('user-agent'));
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});
app.delete('/api/push/subscribe/:id', (req, res) => {
  if (!PUSH_ENABLED) return pushDisabled(res);
  if (!/^[0-9a-f]{8}$/.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid subscription id' });
  }
  const removed = pushManager.removeSubscription(req.params.id);
  res.json({ ok: true, removed });
});
// Per-device mute lists. Keyed by the subscription's endpoint URL — the same
// capability the client uses to identify itself elsewhere. The endpoint is
// treated as a possession token (matches /api/push/subscribe's model on a
// tailnet-only deployment).
const SESSION_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const WINDOW_KEY_RE   = /^[a-zA-Z0-9_-]{1,64}:\d{1,4}$/;
const MUTE_LIST_CAP   = 100;

function validateMuteList(list, re) {
  if (!Array.isArray(list)) return 'must be an array';
  if (list.length > MUTE_LIST_CAP) return `too many entries (max ${MUTE_LIST_CAP})`;
  for (const entry of list) {
    if (typeof entry !== 'string' || !re.test(entry)) return `invalid entry: ${entry}`;
  }
  return null;
}

app.get('/api/push/mutes', (req, res) => {
  if (!PUSH_ENABLED) return pushDisabled(res);
  const endpoint = req.query.endpoint;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) {
    return res.status(400).json({ error: 'endpoint query param required (https URL)' });
  }
  const mutes = pushManager.getMutes(endpoint);
  if (!mutes) return res.status(404).json({ error: 'No subscription for that endpoint' });
  res.json(mutes);
});

app.patch('/api/push/mutes', (req, res) => {
  if (!PUSH_ENABLED) return pushDisabled(res);
  const body = req.body || {};
  if (typeof body.endpoint !== 'string' || !body.endpoint.startsWith('https://')) {
    return res.status(400).json({ error: 'endpoint required in body (https URL)' });
  }
  const patch = {};
  if (body.mutedSessions !== undefined) {
    const err = validateMuteList(body.mutedSessions, SESSION_NAME_RE);
    if (err) return res.status(400).json({ error: `mutedSessions: ${err}` });
    patch.mutedSessions = body.mutedSessions;
  }
  if (body.mutedWindows !== undefined) {
    const err = validateMuteList(body.mutedWindows, WINDOW_KEY_RE);
    if (err) return res.status(400).json({ error: `mutedWindows: ${err}` });
    patch.mutedWindows = body.mutedWindows;
  }
  const result = pushManager.setMutes(body.endpoint, patch);
  if (!result) return res.status(404).json({ error: 'No subscription for that endpoint' });
  res.json(result);
});

// Test endpoint — fan out a hand-crafted payload to every subscription.
// Useful for verifying VAPID + SW + push service delivery end-to-end
// without waiting for a real bell. Remove or gate this once bell-transition
// pushes are wired up.
app.post('/api/push/test', async (req, res) => {
  if (!PUSH_ENABLED) return pushDisabled(res);
  const result = await pushManager.fanout({
    title: (req.body && req.body.title) || 'Hearthbay test',
    body: (req.body && req.body.body) || 'If you see this, push notifications are working.',
    tag: 'hearthbay-test',
    data: { test: true },
  });
  res.json(result);
});

// Dev live-reload: SSE endpoint + fs.watch on public/.
// Any save to public/* fans out a "reload" event to every connected client.
const reloadClients = new Set();
app.get('/api/reload-events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  res.write('retry: 1000\n\n');
  reloadClients.add(res);
  req.on('close', () => reloadClients.delete(res));
});

let reloadTimer = null;
fs.watch(path.join(__dirname, 'public'), (_eventType, filename) => {
  if (!filename) return;
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    for (const c of reloadClients) c.write('data: reload\n\n');
  }, 100);
});

app.get('/api/windows', async (req, res) => {
  const windows = await backend.listWindows(SESSIONS);
  res.json(windows.filter((w) => !isHiddenWindow(w)));
});

// Create a new tmux window and launch the selected tool in it. The client
// sends a `tool` id; the id -> command mapping lives in the server-side
// registry (strict allowlist), so no raw command ever crosses the wire.
app.post('/api/session/:session', async (req, res) => {
  const { session } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  const name = (req.body && req.body.name) ? req.body.name.replace(/[^a-zA-Z0-9_.-]/g, '-') : 'new';
  const body = req.body || {};
  // Resolve which command to launch:
  //   1. new client: a `tool` id -> registry command (allowlist-validated).
  //   2. legacy client: no `tool`, `shell:true` -> shell only, else claude
  //      (with the yolo flag inferred from the session name, as before).
  let cmd;
  if (body.tool != null) {
    if (!tools.hasTool(TOOL_REGISTRY, body.tool)) {
      return res.status(400).json({ error: 'Invalid tool' });
    }
    cmd = tools.commandFor(TOOL_REGISTRY, body.tool);
  } else if (body.shell) {
    cmd = '';
  } else {
    cmd = session.includes('yolo')
      ? tools.commandFor(TOOL_REGISTRY, 'claude-yolo')
      : tools.commandFor(TOOL_REGISTRY, 'claude');
  }
  // An empty command means "shell only": open the window, send nothing.
  const launch = cmd ? cmd : null;
  try {
    if (await backend.hasSession(session)) {
      await backend.newWindow(session, { name, cwd: SESSION_CWD });
      if (launch) backend.sendKeys(`${session}:${name}`, launch, 'Enter');
    } else {
      await backend.newSession(session, { name, cwd: SESSION_CWD });
      if (launch) backend.sendKeys(session, launch, 'Enter');
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Kill a tmux window
app.delete('/api/session/:session/:index', (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  backend.killWindow(session, index).then(
    () => res.json({ ok: true }),
    (err) => res.status(500).json({ error: err.message }),
  );
});

app.post('/api/terminal/:session/:index', async (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  const idx = parseInt(index, 10);
  const port = manager.spawn(session, idx);
  // Confirm ttyd actually came up before handing the port back — otherwise a
  // ttyd that crashes on launch (e.g. the libwebsockets/ttyd ABI skew) would
  // just leave the client with a blank terminal iframe and no error. See
  // scripts/doctor.sh for the standalone preflight that checks the same thing.
  const ready = await manager.ensureReady(session, idx);
  if (!ready.ok) {
    console.error(`ttyd not ready for ${session}:${idx}: ${ready.error}`);
    return res.status(502).json({ error: ready.error });
  }
  res.json({ port });
});

app.delete('/api/terminal/:session/:index', (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  manager.kill(session, parseInt(index, 10));
  res.json({ ok: true });
});

const ALLOWED_ACTIONS = {
  'scroll-up': (target) => {
    backend.enterCopyMode(target);
    setTimeout(() => backend.sendKeys(target, 'PageUp'), 50);
  },
  'scroll-down': (target) => {
    backend.sendKeys(target, 'PageDown');
  },
  'scroll-exit': (target) => {
    // Escape first to dismiss a copy-mode search/command prompt — there a bare
    // `q` is just typed into the search term and never exits. Then `-X cancel`,
    // tmux's canonical "leave copy-mode", which can't be swallowed as a literal
    // key. If not in a mode the cancel is a harmless no-op.
    backend.sendKeys(target, 'Escape');
    setTimeout(() => backend.sendCopyCommand(target, 'cancel'), 20);
  },
  'copy-cancel': (target) => {
    // Leave copy-mode from any entry point (swipe, wheel-via-mouse, manual) and
    // snap back to the live tail. `cancel` is the canonical copy-mode exit; when
    // the pane isn't in a mode it's a harmless no-op ("not in a mode") that sends
    // no key to the app. Unlike scroll-exit it emits no bare Escape, so it's safe
    // to fire unconditionally — the native client can't reliably know when the
    // engine's own mouse handling put the pane into copy-mode.
    backend.sendCopyCommand(target, 'cancel');
  },
  'line-up': (target) => {
    backend.enterCopyMode(target);
    // `scroll-up` moves the VIEWPORT up a line; a bare `Up` only moves the copy
    // cursor and doesn't scroll until the cursor reaches the top edge (the
    // "cursor moves but the screen doesn't" swipe bug).
    setTimeout(() => backend.sendCopyCommand(target, '-N', '3', 'scroll-up'), 50);
  },
  'line-down': (target) => {
    // `scroll-down` scrolls the viewport; a no-op when not in copy-mode (vs a
    // bare `Down` which would leak arrow keys to the app on a downward swipe).
    backend.sendCopyCommand(target, '-N', '3', 'scroll-down');
  },
  // Phase 1: keys missing from mobile soft keyboards.
  'key-esc':    (t) => backend.sendKeys(t, 'Escape'),
  'key-tab':    (t) => backend.sendKeys(t, 'Tab'),
  'key-up':     (t) => backend.sendKeys(t, 'Up'),
  'key-down':   (t) => backend.sendKeys(t, 'Down'),
  'key-left':   (t) => backend.sendKeys(t, 'Left'),
  'key-right':  (t) => backend.sendKeys(t, 'Right'),
  'key-ctrl-c': (t) => backend.sendKeys(t, 'C-c'),
  // Phase 3: text-editing operations on the prompt.
  'key-home':   (t) => backend.sendKeys(t, 'Home'),
  'key-end':    (t) => backend.sendKeys(t, 'End'),
  'key-del':    (t) => backend.sendKeys(t, 'DC'),
  'key-backspace': (t) => backend.sendKeys(t, 'BSpace'),
  'key-ctrl-w': (t) => backend.sendKeys(t, 'C-w'),
  'key-ctrl-u': (t) => backend.sendKeys(t, 'C-u'),
  'key-ctrl-k': (t) => backend.sendKeys(t, 'C-k'),
};

app.post('/api/action/:session/:index/:action', (req, res) => {
  const { session, index, action } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  const handler = ALLOWED_ACTIONS[action];
  if (!handler) {
    return res.status(400).json({ error: 'Invalid action' });
  }
  handler(`${session}:${index}`);
  res.json({ ok: true });
});

// Phase 4 backlog: macro endpoint for sending literal text snippets
// ("/plan", "/clear", "think hard about ...") to the prompt. Uses
// tmux send-keys -l so tokens aren't interpreted as named keys.
const MAX_MACRO_LEN = 200;
// Reject most C0 control chars; allow \t (\x09) and \n (\x0A) so prefixes
// with newlines or tabs (rare but possible) work, plus DEL (\x7F).
const MACRO_BAD = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
app.post('/api/macro/:session/:index', (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  const text = req.body && req.body.text;
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_MACRO_LEN) {
    return res.status(400).json({ error: `text required (1..${MAX_MACRO_LEN} chars)` });
  }
  if (MACRO_BAD.test(text)) {
    return res.status(400).json({ error: 'text contains disallowed control characters' });
  }
  backend.sendLiteral(`${session}:${index}`, text);
  res.json({ ok: true });
});

// Capture a pane's text so the mobile UI can lift it out of the ttyd canvas into
// a native (selectable) DOM element. -p prints to stdout, -J joins wrapped lines
// so a long prompt comes back as one logical line. ?scrollback=<n> opts into n
// lines of history (default is the visible viewport only). Read-only; session is
// allowlist-validated and index is an int, both passed as a single argv element
// to execFile (no shell), so this can't be turned into a command-injection.
const CAPTURE_MAX_SCROLLBACK = 5000;
app.get('/api/capture/:session/:index', (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  let scrollback;
  if (req.query.scrollback === 'all') {
    // Entire pane history (bounded by the engine's history-limit and maxBuffer).
    // This is the grab default so a prompt that scrolled off the visible screen
    // is still in the captured text — the whole point of the copy overlay.
    scrollback = 'all';
  } else {
    let lines = parseInt(req.query.scrollback, 10);
    if (isNaN(lines) || lines < 0) lines = 0;
    if (lines > CAPTURE_MAX_SCROLLBACK) lines = CAPTURE_MAX_SCROLLBACK;
    scrollback = lines;
  }
  // Time the capture and report its size so the copy-overlay diagnostics (debug
  // gate) can split server-capture cost from network + client layout.
  // Same-origin fetch, so these custom headers are readable without CORS expose.
  const t0 = process.hrtime.bigint();
  backend.capturePane(session, index, { scrollback }).then((stdout) => {
    const captureMs = Number(process.hrtime.bigint() - t0) / 1e6;
    res.set('X-Capture-Ms', captureMs.toFixed(1));
    res.set('X-Capture-Bytes', String(Buffer.byteLength(stdout)));
    res.type('text/plain; charset=utf-8').send(stdout);
  }, () => res.status(500).json({ error: 'capture failed' }));
});

// Send arbitrary-length text into a pane via a tmux paste-buffer. The macro
// endpoint above (send-keys -l) is capped at 200 chars and rejects control
// chars, so it can't carry a multi-line generated prompt. We feed the bytes via
// `load-buffer -b <buf> -` reading from stdin — set-buffer takes the text as a
// command argument and rejects anything large with "command too long", whereas
// load-buffer has no such limit and the text never touches argv at all. Then
// paste-buffer -p uses bracketed paste so the target app treats it as pasted
// content (not per-newline submits); -d deletes the temp buffer afterwards.
// With { submit: true } we follow up with Enter.
const MAX_PASTE_LEN = 100 * 1024;
app.post('/api/paste/:session/:index', (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  const text = req.body && req.body.text;
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_PASTE_LEN) {
    return res.status(400).json({ error: `text required (1..${MAX_PASTE_LEN} chars)` });
  }
  const submit = req.body && req.body.submit === true;
  const target = `${session}:${index}`;
  backend.paste(target, text, { submit }).then(
    () => res.json({ ok: true }),
    (err) => res.status(500).json({ error: err.message }),
  );
});

// Phase 2: chord/sequence endpoint for modifier combos + multi-key sequences
// (Shift+Tab, Ctrl+R, Escape Escape, etc.). Body: { seq: "..." }.
// Tokens are space-separated; each token must match (C-|S-|M-)*Alnum so we
// can't be tricked into shelling out arbitrary args to tmux.
const KEY_TOKEN = /^([CSM]-)*[A-Za-z0-9]+$/;
const MAX_SEQ_TOKENS = 8;
app.post('/api/key/:session/:index', (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  const seq = req.body && req.body.seq;
  if (typeof seq !== 'string' || seq.length === 0 || seq.length > 64) {
    return res.status(400).json({ error: 'seq required (1..64 chars)' });
  }
  const tokens = seq.trim().split(/\s+/);
  if (tokens.length === 0 || tokens.length > MAX_SEQ_TOKENS) {
    return res.status(400).json({ error: 'seq token count out of range' });
  }
  for (const t of tokens) {
    if (!KEY_TOKEN.test(t)) {
      return res.status(400).json({ error: `invalid token: ${t}` });
    }
  }
  backend.sendChord(`${session}:${index}`, tokens);
  res.json({ ok: true });
});

// Image upload endpoint. Multer writes the file to UPLOAD_DIR with a temp name,
// then we rename it to <timestamp>-<hex>.<ext> where ext comes from the
// validated MIME (not the client filename). The absolute path is then sent to
// the pane via `tmux send-keys -l` (literal mode — tokens like `Enter`/`C-c`
// in a filename can't break out of the buffer). A trailing space follows the
// path so the user can type more without a manual space first.
//
// Multer error handling note: errors thrown from fileFilter (415) or the
// LIMIT_FILE_SIZE limit (413) surface through Express's standard 4-arg error
// middleware below.
app.post('/api/upload/:session/:index', (req, res) => {
  if (!uploadsEnabled) {
    return res.status(503).json({ error: `Uploads disabled — UPLOAD_DIR (${UPLOAD_DIR}) is not writable` });
  }
  const { session, index } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  upload.single('file')(req, res, (err) => {
    if (err) {
      // A partial file may have been written before the error (e.g. the upload
      // was interrupted mid-stream over a flaky link) — multer doesn't always
      // clean it up, leaving orphan tmp-* files. Remove it, and log the cause
      // so "upload failed" is diagnosable rather than silent.
      if (req.file && req.file.path) fs.unlink(req.file.path, () => {});
      console.error(`Upload failed (${session}:${index}): ${err.code || ''} ${err.message || err}`.trim());
      // MulterError codes → HTTP status. Custom fileFilter errors carry .status.
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'File too large' });
      }
      if (err.status) {
        return res.status(err.status).json({ error: err.message });
      }
      if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
        return res.status(400).json({ error: err.message });
      }
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded (field name must be "file")' });
    }
    const mime = (req.file.mimetype || '').toLowerCase();
    const ext = MIME_TO_EXT[mime];
    if (!ext) {
      // Shouldn't happen — fileFilter would've rejected first — but be safe.
      fs.unlink(req.file.path, () => {});
      return res.status(415).json({ error: `Unsupported MIME type: ${mime}` });
    }
    const finalName = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
    const finalPath = path.join(UPLOAD_DIR, finalName);
    fs.rename(req.file.path, finalPath, (renameErr) => {
      if (renameErr) {
        fs.unlink(req.file.path, () => {});
        console.error(`Upload rename failed (${session}:${index}): ${renameErr.message}`);
        return res.status(500).json({ error: `Failed to save upload: ${renameErr.message}` });
      }
      const target = `${session}:${index}`;
      // Trailing space so the user can type more without a manual space first.
      backend.sendLiteral(target, finalPath + ' ', (sendErr) => {
        if (sendErr) {
          // File saved but the path couldn't be injected (e.g. the session/window
          // is gone). Keep the file (it's a valid upload), but log why.
          console.error(`Upload send-keys failed (${session}:${index}): ${sendErr.message.trim()}`);
          return res.status(500).json({ error: sendErr.message });
        }
        res.json({
          path: finalPath,
          name: path.basename(finalPath),
          originalName: req.file.originalname || null,
        });
      });
    });
  });
});

// File browser: list a directory inside the agent's working dir. The root is
// the window's live pane_current_path; ?path is a relative subpath, jailed by
// withJail. Read-only — see file-browser.md.
// File browser: list the roots this window may browse — its terminal cwd plus
// the repo's git worktrees, each tagged with which window's agent owns it. The
// client picks one and passes it back as ?root=; withJail re-validates it.
app.get('/api/roots/:session/:index', (req, res) => {
  if (!FILEBROWSER_ENABLED) return res.status(503).json({ error: 'File browser disabled' });
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  paneCwd(session, index, (err, cwd) => {
    if (err) return res.status(404).json({ error: 'Working directory not found' });
    let roots;
    try {
      roots = worktrees.buildRoots({
        cwd, session, index,
        sessions: SESSIONS,
        gitEnabled: FILEBROWSER_WORKTREES,
        denyConfig: fbDenyConfig,
      });
    } catch (_) {
      // Discovery is best-effort; fall back to the terminal root alone.
      roots = [{ path: cwd, kind: 'terminal', label: path.basename(cwd) || cwd, branch: null, owner: 'self', isDefault: true }];
    }
    res.set('Cache-Control', 'no-store');
    res.json({ roots });
  });
});

// Tier 3 worktree ownership: a Claude Code hook (PostToolUse on Enter/Exit
// Worktree) POSTs the agent's tmux pane id + worktree cwd so /api/roots can tag
// that worktree exactly, the instant the agent switches. Body: { pane, cwd,
// event }. An empty/absent cwd (e.g. ExitWorktree) clears the pane's override.
// Note: this only feeds ownership *labels*; the browse allowlist is still
// derived from git, never from this signal, so a bogus post can't widen a jail.
app.post('/api/agent-cwd', (req, res) => {
  if (!FILEBROWSER_ENABLED) return res.status(503).json({ error: 'File browser disabled' });
  const body = req.body || {};
  const pane = typeof body.pane === 'string' ? body.pane : '';
  if (!/^%\d+$/.test(pane)) return res.status(400).json({ error: 'Invalid pane' });
  const cwd = typeof body.cwd === 'string' ? body.cwd : '';
  if (cwd.length > 4096) return res.status(400).json({ error: 'cwd too long' });
  worktrees.recordAgentCwd(pane, cwd || null);
  res.status(204).end();
});

app.get('/api/files/:session/:index', (req, res) => {
  withJail(req, res, (abs, root) => {
    let result;
    try {
      result = filebrowser.listDir(abs, root, { denyConfig: fbDenyConfig, listMax: FILEBROWSER_LIST_MAX });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message });
    }
    let realRoot;
    try { realRoot = fs.realpathSync(root); } catch (_) { return res.status(404).json({ error: 'Working directory not found' }); }
    const rel = path.relative(realRoot, abs);
    // parent === null means we're at the jail root — the UI offers no way up.
    const parent = rel === '' ? null : (path.dirname(rel) === '.' ? '' : path.dirname(rel));
    res.set('Cache-Control', 'no-store');
    res.json({ root: realRoot, path: rel, parent, truncated: result.truncated, entries: result.entries });
  });
});

// File browser: stream one file. Inline for images (lightbox), 3D models (the
// three.js viewer), KiCad documents, PDFs and text (code viewer, always
// text/plain so html/svg can't execute); everything else, and ?download=1, is
// sent as an attachment so the phone's Save/Open sheet appears.
app.get('/api/files/:session/:index/raw', (req, res) => {
  withJail(req, res, (abs) => {
    let st;
    try { st = fs.statSync(abs); } catch (_) { return res.status(404).json({ error: 'Not found' }); }
    if (!st.isFile()) return res.status(400).json({ error: 'Not a file' });

    const name = path.basename(abs);
    const info = filebrowser.classify(name);
    // The text/hex viewer fetches bytes with ?view=1 and renders them itself
    // (textContent / hex dump — never injected as html/svg), so any file is safe
    // to hand it inline regardless of classify(). We still cap the size and keep
    // nosniff + octet-stream so the browser never executes the bytes.
    const wantView = req.query.view === '1';
    const wantDownload = !wantView && (req.query.download === '1' || !info.inline);

    // Inline size caps — over the cap the client falls back to download.
    if (wantView) {
      if (st.size > FILEBROWSER_INLINE_MAX) return res.status(413).json({ error: 'Too large to preview' });
    } else if (!wantDownload) {
      const cap = info.kind === 'image' ? FILEBROWSER_IMAGE_MAX
        : info.kind === 'model' ? FILEBROWSER_MODEL_MAX
        : info.kind === 'ecad' ? FILEBROWSER_ECAD_MAX
        : FILEBROWSER_INLINE_MAX;
      if (st.size > cap) return res.status(413).json({ error: 'Too large to preview' });
    }

    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'no-store');
    if (wantDownload) {
      const safe = name.replace(/[^A-Za-z0-9._-]/g, '_') || 'download';
      res.set('Content-Type', 'application/octet-stream');
      res.set('Content-Disposition', `attachment; filename="${safe}"`);
    } else if (wantView) {
      res.set('Content-Type', 'application/octet-stream');
    } else {
      res.set('Content-Type', info.mime);
    }
    res.set('Content-Length', String(st.size));
    const stream = fs.createReadStream(abs);
    stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.destroy(); });
    stream.pipe(res);
  });
});

// Git review (#45): what changed in the selected root, and the diff for one
// file — so a worktree can be reviewed from a phone without dropping into the
// terminal. Both routes reuse withJailRoot (same FILEBROWSER_ENABLED gate,
// session/index validation, tmux-derived root and ?root allowlist as the file
// routes) and are strictly read-only: see lib/gitreview.js for why nothing here
// can write to the repo.
function gitDisabled(res) {
  return res.status(503).json({ error: 'Git review disabled' });
}

// Changed files for the pane's worktree (or the selected worktree root).
// Not-a-repo is a 200 with repo:false, not an error — the client renders "not a
// git repository" rather than a failure state.
app.get('/api/git/status/:session/:index', (req, res) => {
  if (!FILEBROWSER_GIT) return gitDisabled(res);
  withJailRoot(req, res, (root) => {
    let realRoot;
    try { realRoot = fs.realpathSync(root); } catch (_) { return res.status(404).json({ error: 'Working directory not found' }); }
    let out;
    try {
      out = gitreview.gitStatus(realRoot, {
        max: FILEBROWSER_LIST_MAX,
        // The deny-list decides which changed paths may be NAMED. `.git` is on
        // it, so the repository database is never listed even though git could
        // report it; a changed `.env` is dropped here, which also makes it
        // un-diffable below (the diff route applies the same check).
        isAllowed: (rel) => !filebrowser.isDenied(path.join(realRoot, rel), fbDenyConfig),
      });
    } catch (err) {
      return res.status(500).json({ error: 'Could not read git status' });
    }
    res.set('Cache-Control', 'no-store');
    res.json({ root: realRoot, ...out });
  });
});

// Unified diff for ONE file, as structured JSON (hunks → typed lines) rather
// than as text or pre-coloured HTML. The client styles by line type and puts the
// text in DOM text nodes, so untrusted diff content never reaches markup.
app.get('/api/git/diff/:session/:index', (req, res) => {
  if (!FILEBROWSER_GIT) return gitDisabled(res);
  withJailRoot(req, res, (root, rel) => {
    // Lexical jail: a deleted or renamed-away file has no inode to realpath, so
    // resolveJailed can't be used. The value only ever becomes a `:(literal)`
    // pathspec for git, never an fs path — except in the untracked case below,
    // which does realpath-jail it.
    const bad = gitreview.checkRepoRelPath(rel);
    if (bad) return res.status(bad.status).json({ error: bad.error });
    let realRoot;
    try { realRoot = fs.realpathSync(root); } catch (_) { return res.status(404).json({ error: 'Working directory not found' }); }
    if (filebrowser.isDenied(path.join(realRoot, rel), fbDenyConfig)) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const oldRaw = req.query.old != null ? String(req.query.old) : '';
    let oldPath = null;
    if (oldRaw) {
      if (oldRaw.length > 4096) return res.status(400).json({ error: 'Path too long' });
      const badOld = gitreview.checkRepoRelPath(oldRaw);
      if (badOld) return res.status(badOld.status).json({ error: badOld.error });
      if (filebrowser.isDenied(path.join(realRoot, oldRaw), fbDenyConfig)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      oldPath = oldRaw;
    }
    // Untracked files have nothing in the index to diff against, so they go
    // through `git diff --no-index`, which reads the file off disk. That read
    // gets the full realpath jail (an untracked file does exist, so it can) —
    // otherwise an untracked symlink pointing at /etc/passwd would be readable
    // through the diff endpoint.
    const untracked = req.query.untracked === '1';
    if (untracked) {
      let abs;
      try {
        abs = filebrowser.resolveJailed(realRoot, rel);
      } catch (jailErr) {
        return res.status(jailErr.status || 400).json({ error: jailErr.message });
      }
      if (filebrowser.isDenied(abs, fbDenyConfig)) return res.status(403).json({ error: 'Access denied' });
      let st;
      try { st = fs.lstatSync(abs); } catch (_) { return res.status(404).json({ error: 'Not found' }); }
      if (!st.isFile()) return res.status(400).json({ error: 'Not a file' });
    }
    const ctxRaw = parseInt(req.query.context, 10);
    let out;
    try {
      out = gitreview.gitFileDiff(realRoot, rel, {
        maxBytes: FILEBROWSER_DIFF_MAX,
        context: Number.isFinite(ctxRaw) ? ctxRaw : 3,
        oldPath,
        untracked,
      });
    } catch (err) {
      return res.status(500).json({ error: 'Could not diff this file' });
    }
    if (!out.ok) return res.status(out.status || 500).json({ error: out.error || 'Could not diff this file' });
    res.set('Cache-Control', 'no-store');
    res.json({
      root: realRoot,
      path: rel,
      oldPath,
      untracked,
      binary: out.binary,
      truncated: out.truncated,
      insertions: out.insertions,
      deletions: out.deletions,
      hunks: out.hunks,
      files: out.files,
    });
  });
});

// Proxy HTTP requests to ttyd: /term/:port/* -> localhost:port/term/port/*
// ttyd is started with -b /term/PORT so it expects the full path
app.use('/term', (req, res) => {
  const match = req.url.match(/^\/(\d+)(\/|$)/);
  if (!match) return res.status(400).end('Invalid');
  const port = parseInt(match[1], 10);
  if (isNaN(port) || port < TTYD_PORT_START || port > TTYD_PORT_START + 30) {
    return res.status(400).end('Invalid port');
  }
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  // Forward with full path intact — ttyd expects /term/PORT/...
  req.url = '/term' + req.url;
  proxy.web(req, res, { target: `http://127.0.0.1:${port}` });
});

const server = http.createServer(app);

// Proxy WebSocket upgrades to ttyd. Upgrades bypass Express, so the
// Host/Origin guard must run here too — this socket is a live terminal.
server.on('upgrade', (req, socket, head) => {
  if (!netguard.upgradeAllowed(req, socket, ALLOWED_HOSTS, REQUIRED_TS_USER)) return;

  // First-party terminal path (HEARTHBAY_TERM=native): /ws/term/:session/:index.
  // netguard already ran above — same auth as the ttyd socket. We terminate the
  // WebSocket here (handleUpgrade) and hand the live socket to the PTY bridge.
  // Session/index are validated against the monitored-session allowlist before
  // any tmux attach, so the socket can't target an arbitrary window.
  if (TERM_BACKEND === 'native') {
    const nm = req.url.match(/^\/ws\/term\/([^/]+)\/(\d+)(?:\?|$)/);
    if (nm) {
      const session = decodeURIComponent(nm[1]);
      const index = nm[2];
      if (!validateSession(session) || !validateIndex(index)) {
        return socket.destroy();
      }
      const url = new URL(req.url, 'http://localhost');
      const cols = url.searchParams.get('cols');
      const rows = url.searchParams.get('rows');
      nativeWss.handleUpgrade(req, socket, head, (ws) => {
        nativeTerm.attach(ws, session, parseInt(index, 10), { cols, rows });
      });
      return;
    }
    // Not the native route — fall through to the ttyd proxy below (e.g. the
    // /term/PORT/ws socket is still used by any ttyd page left open).
  }

  const match = req.url.match(/^\/term\/(\d+)(\/|$)/);
  if (!match) return socket.destroy();
  const port = parseInt(match[1], 10);
  if (isNaN(port) || port < TTYD_PORT_START || port > TTYD_PORT_START + 30) {
    return socket.destroy();
  }
  // Forward with full path — ttyd expects /term/PORT/ws
  proxy.ws(req, socket, head, { target: `http://127.0.0.1:${port}` });
});

server.listen(PORT, BIND_HOST, () => {
  console.log(`hearthbay running on http://localhost:${PORT}`);
  console.log(`Bind: ${BIND_HOST}${BIND_HOST === '0.0.0.0'
    ? ' — ALL interfaces, including your LAN; set HEARTHBAY_HOST=tailscale to restrict (see security.md)'
    : ''}`);
  if (ALLOWED_HOSTS.wildcard) {
    console.log('Host/Origin validation: DISABLED (HEARTHBAY_ALLOWED_HOSTS=*)');
  } else {
    console.log(`Host/Origin allowlist: ${[...ALLOWED_HOSTS.hosts].sort().join(', ')}`);
  }
  if (REQUIRED_TS_USER) {
    console.log(`Requiring Tailscale identity: ${REQUIRED_TS_USER}${BIND_HOST !== '127.0.0.1'
      ? ' — WARNING: only trustworthy when bound to 127.0.0.1 behind tailscale serve'
      : ''}`);
  }
  console.log(`Monitoring sessions: ${SESSIONS.join(', ')}`);
  console.log(`Terminal backend: ${TERM_BACKEND}${TERM_BACKEND === 'native' ? ' (first-party xterm.js + node-pty)' : ' (ttyd proxy)'}`);
  if (TERM_BACKEND === 'ttyd') console.log(`ttyd: ${TTYD_PATH}`);
  if (uploadsEnabled) {
    console.log(`Uploads: ${UPLOAD_DIR} (max ${UPLOAD_MAX_BYTES} bytes, retention ${UPLOAD_RETENTION_DAYS}d)`);
  } else {
    console.log('Uploads: disabled (UPLOAD_DIR not writable)');
  }
  if (FILEBROWSER_ENABLED) {
    console.log(`File browser: enabled (inline max ${FILEBROWSER_INLINE_MAX}B, image max ${FILEBROWSER_IMAGE_MAX}B, model max ${FILEBROWSER_MODEL_MAX}B, ecad max ${FILEBROWSER_ECAD_MAX}B)`);
    console.log(`Git review: ${FILEBROWSER_GIT ? `enabled (diff max ${FILEBROWSER_DIFF_MAX}B)` : 'disabled (set FILEBROWSER_GIT=1 to enable)'}`);
  } else {
    console.log('File browser: disabled (set FILEBROWSER_ENABLED=1 to enable)');
  }
  if (PUSH_ENABLED) {
    console.log(`Push: enabled (${pushManager.subscriptionCount()} subscription(s) loaded, poll ${PUSH_POLL_MS}ms)`);
    // First tick baselines lastBellState without firing pushes (pushFirstRun
    // guard). Subsequent ticks detect false→true transitions and fan out.
    pushPollTick();
    setInterval(pushPollTick, PUSH_POLL_MS);
  } else {
    console.log('Push: disabled (set PUSH_ENABLED=1 to enable)');
  }
});

// Kick off upload cleanup at startup and every 6h. Files older than
// UPLOAD_RETENTION_DAYS are deleted. Skipped entirely if uploads are disabled.
if (uploadsEnabled) {
  cleanupOldUploads();
  const cleanupTimer = setInterval(cleanupOldUploads, CLEANUP_INTERVAL_MS);
  if (cleanupTimer.unref) cleanupTimer.unref();
}

function shutdown() {
  console.log('Shutting down, cleaning up ttyd processes...');
  bellWatcher.stop();
  manager.killAll();
  nativeTerm.killAll();
  server.close();
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
