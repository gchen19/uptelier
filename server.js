const express = require('express');
const path = require('path');
const http = require('http');
const httpProxy = require('http-proxy');
const crypto = require('crypto');
const multer = require('multer');
const { pipeline } = require('stream');
const { execFileSync } = require('child_process');
const os = require('os');
const fs = require('fs');

// Load .env if present. This MUST run before any other ./lib require:
// getBackend() picks the multiplexer engine from UPTELIER_ENGINE at
// construction time — and worktrees.js constructs it at require time — so a
// loader placed after those lines makes every engine/binary variable in .env
// silently inert (the live-service bug: UPTELIER_ENGINE in .env was ignored
// and the tmux engine booted instead).
const { stateHome } = require('./lib/state-home');
const { loadDotEnv, settingsProblems } = require('./lib/settings');
loadDotEnv(path.join(__dirname, '.env'));

const handoff = require('./lib/handoff');
const { ShellRegistry, publicShells, syntaxOf } = require('./lib/shells');
const { getBackend, engineName, windowsPty, PARK_WINDOW, SENTINEL_WINDOW } = require('./lib/terminal-backend');

// Fail fast on a setting that can't work, such as an engine that no longer exists
// (UPTELIER_ENGINE=zellij), rather than booting something else. Checked here,
// before ./lib/worktrees constructs the backend at require time, so the operator
// sees one line, not a stack.
{
  const problems = settingsProblems();
  for (const p of problems) console.error(`uptelier: ${p}`);
  if (problems.length) process.exit(1);
}

// Hidden windows the engine keeps for bookkeeping — never shown to the client.
// PARK_WINDOW is the #89 bell-park; SENTINEL_WINDOW is the retired sentinel,
// still filtered in case one lingers from a pre-upgrade run.
const isHiddenWindow = (w) => w.name === PARK_WINDOW || w.name === SENTINEL_WINDOW;
const version = require('./lib/version');
const filebrowser = require('./lib/filebrowser');
const { recentFiles } = require('./lib/recent-files');
const { paneState } = require('./lib/pane-state');
const worktrees = require('./lib/worktrees');
const gitreview = require('./lib/gitreview');
const preview = require('./lib/preview');
const { Lookup, Grants, isGrant } = require('./lib/file-refs');
const { ProjectIndexes } = require('./lib/project-index');
const { openFile, streamFile } = require('./lib/send-file');
const TtydManager = require('./lib/ttyd-manager');
const NativeTermManager = require('./lib/native-term');
const { WebSocketServer } = require('ws');
const PushManager = require('./lib/push-manager');
const { Notifier, LEVELS: NOTIFY_LEVELS } = require('./lib/notifier');
const netguard = require('./lib/netguard');
const tools = require('./lib/tools');
const { AgentUsage } = require('./lib/agent-usage');
const transcript = require('./lib/claude-transcript');
const agents = require('./lib/agents');
const { ScreenFolders } = require('./lib/screen-folder');
const windowStatus = require('./lib/window-status');
const windowMeta = require('./lib/window-meta');
const { topicOf, displayName } = require('./lib/window-topic');
const { Projects } = require('./lib/window-project');
const { WindowRecords } = require('./lib/window-records');
const { TmuxMirror } = require('./lib/tmux-mirror');
const { SigninRelay, listeners, windowCols, BACK_ROWS } = require('./lib/signin-relay');
const signinCode = require('./lib/signin-code');
const signinRecords = require('./lib/signin-records');
const UptelTui = require('./public/tui-detect.js');

// The multiplexer engine, behind the TerminalBackend seam (#87). Every tmux
// invocation in this file funnels through `backend` so a second engine can be
// swapped in without touching the route handlers.
const backend = getBackend();

const zlib = require('zlib');

// Config from env with defaults
const PORT = parseInt(process.env.UPTELIER_PORT || '7682', 10);
// Network guard (see security.md). UPTELIER_HOST picks the bind interface;
// unset, only this computer can connect ("tailscale" resolves the machine's
// Tailscale IPv4; throwing here is deliberate — systemd retries until
// tailscaled is up). The allowlist
// rejects requests whose Host/Origin doesn't name this machine, which is
// the DNS-rebinding defense; UPTELIER_ALLOWED_HOSTS adds extras (e.g. a
// reverse-proxy name) or "*" to disable. UPTELIER_REQUIRE_TS_USER gates
// every request on the identity header injected by `tailscale serve` —
// only meaningful with UPTELIER_HOST=127.0.0.1 behind that proxy.
const BIND_HOST = netguard.resolveBindHost(process.env.UPTELIER_HOST);
const ALLOWED_HOSTS = netguard.buildAllowedHosts(process.env.UPTELIER_ALLOWED_HOSTS, { publicUrl: process.env.UPTELIER_PUBLIC_URL });
const REQUIRED_TS_USER = (process.env.UPTELIER_REQUIRE_TS_USER || '').trim();
// ttyd is only required for the legacy ttyd backend. The default native backend
// needs no ttyd, so a missing binary must NOT take the server down (README and
// doctor.sh both treat ttyd as optional). Resolve it as required only when
// UPTELIER_TERM=ttyd; otherwise absence yields a null path and a warning.
const TTYD_REQUIRED = (process.env.UPTELIER_TERM || 'native').trim().toLowerCase() === 'ttyd';
const TTYD_PATH = process.env.TTYD_PATH || findBinary('ttyd', { required: TTYD_REQUIRED });
const SESSIONS = (process.env.TMUX_SESSIONS || 'claude-hub,agy-hub,gemini-hub,copilot-hub,opencode-hub').split(',').map((s) => s.trim());
// Administrator terminals (Windows, lib/admin-backend.js) are one more session.
const { ADMIN_SESSION, COOKIE: ADMIN_COOKIE, cookieOf, namesAdmin } = require('./lib/admin-backend');
const adminTerminals = getBackend().admin || null;
if (adminTerminals && !SESSIONS.includes(ADMIN_SESSION)) SESSIONS.push(ADMIN_SESSION);
// Tool registry: id -> launch command for a fresh window. The single source of
// truth for what "start a tool" means. Operators extend/override it via the
// UPTELIER_TOOLS JSON env (see lib/tools.js); a malformed value warns and
// falls back to defaults rather than taking the server down.
let TOOL_REGISTRY;
// The tool list plus every custom agent with a launch command (re-read when
// its config file changes; UPTELIER_TOOLS entries of the same id win).
function toolRegistry() {
  const extra = agents.customs().filter((c) => c.cmd && !TOOL_REGISTRY.has(c.id));
  if (!extra.length) return TOOL_REGISTRY;
  const m = new Map(TOOL_REGISTRY);
  for (const c of extra) m.set(c.id, { id: c.id, label: c.label, cmd: c.cmd });
  return m;
}
try {
  TOOL_REGISTRY = tools.buildToolRegistry(process.env.UPTELIER_TOOLS);
} catch (err) {
  console.warn(`Tools: ${err.message}; using defaults`);
  TOOL_REGISTRY = tools.buildToolRegistry(null);
}
const TTYD_PORT_START = parseInt(process.env.TTYD_PORT_RANGE_START || '7690', 10);
const TTYD_FONT_SIZE = parseInt(process.env.TTYD_FONT_SIZE || '14', 10);
// Terminal backend: 'native' (default, epic #49 — the first-party xterm.js +
// node-pty + WebSocket path) or 'ttyd' (the legacy proxied-iframe fallback).
// The cutover to native-by-default landed in the epic #49 Phase 3; ttyd stays
// as a one-env-var escape hatch (`UPTELIER_TERM=ttyd`) until the native path
// has soaked and the ttyd machinery is deleted. See mobile-strategy.md and
// .env.example.
const TERM_BACKEND = (process.env.UPTELIER_TERM || 'native').trim().toLowerCase();
// Working directory for sessions/windows started from the web app. Defaults to
// $HOME so behavior is unchanged unless an operator opts into a workspace dir.
// $HOME is unset on native Windows (it's %USERPROFILE%), so fall back to
// os.homedir() before the last-resort '/' — otherwise sessions spawn in '/',
// which isn't a valid cwd on Windows.
const SESSION_CWD =
  process.env.UPTELIER_SESSION_CWD || process.env.HOME || os.homedir() || '/';

// Chat view transcript mode (#144): agent windows launched from here learn
// their session -- Claude and Gemini through a per-launch hook (`claude
// --settings <file>`, GEMINI_CLI_SYSTEM_DEFAULTS_PATH), Copilot and OpenCode by
// choosing the session id, Codex and Antigravity by discovery (lib/agents). UPTELIER_CHAT_TRANSCRIPT=0
// turns it off; the chat view then renders the terminal.
const LAUNCH_SETTINGS = process.env.UPTELIER_CHAT_TRANSCRIPT === '0'
  ? { claude: null, gemini: null }
  : agents.writeLaunchSettings();
// Every upteld window gets these, so an agent started by hand in a shell
// window can find them: Gemini CLI reads its variable itself (its hook then
// maps the window), and a shell wrapper can pass the Claude settings on
// (`claude --settings "$UPTELIER_CLAUDE_SETTINGS"`).
const PANE_ENV = {};
if (LAUNCH_SETTINGS.gemini) PANE_ENV.GEMINI_CLI_SYSTEM_DEFAULTS_PATH = LAUNCH_SETTINGS.gemini;
if (LAUNCH_SETTINGS.claude) PANE_ENV.UPTELIER_CLAUDE_SETTINGS = LAUNCH_SETTINGS.claude;
// The hooks must write where this server reads. An upteld daemon does not
// reliably hand its own environment to its windows (seen on Windows: the
// variable was empty in the pane, so records went to the default folder).
if (process.env.UPTELIER_AGENT_SESSIONS_DIR) PANE_ENV.UPTELIER_AGENT_SESSIONS_DIR = transcript.sessionsDir();
// UPTELIER_BROWSER_HOOK=1: $BROWSER in new terminals, on every engine
// (lib/signin-records.js). null: off, and what is written there is only removed.
const browserHook = signinRecords.setUp();
// Also when it is off: terminals opened while it was on still write.
const sweepSignins = () => signinRecords.sweep(transcript.sessionsDir());
sweepSignins();
setInterval(sweepSignins, signinRecords.SWEEP_MS).unref();

// Image upload config. Defaults match image-upload.md spec.
const UPLOAD_DIR = process.env.UPLOAD_DIR
  || path.join(stateHome(), 'uploads');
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
// Every mesh format shares this cap (.stl/.obj/.ply/.3mf/.glb/.gltf): the ceiling
// is what the phone can parse and hold in GPU memory, which doesn't vary
// meaningfully by container.
const FILEBROWSER_MODEL_MAX = parseInt(process.env.FILEBROWSER_MODEL_MAX || '52428800', 10); // 50 MiB 3D model
// KiCad board/schematic/project handed to the in-browser viewer. Its own cap
// rather than the 1 MiB text one: these are verbose s-expressions and a dense
// multi-layer board clears 1 MiB easily, while still being far smaller than a
// mesh — a filled copper pour is text, not geometry.
const FILEBROWSER_ECAD_MAX = parseInt(process.env.FILEBROWSER_ECAD_MAX || '20971520', 10); // 20 MiB KiCad
// Files opened by the pluggable viewers (public/viewers/: STEP, GDS, waveforms,
// slides, …). Engineering output runs large, but it is all parsed on the phone.
const FILEBROWSER_VIEW_MAX = parseInt(process.env.FILEBROWSER_VIEW_MAX || '104857600', 10); // 100 MiB
const VIEWER_MAX = { mesh: FILEBROWSER_MODEL_MAX, ecad: FILEBROWSER_ECAD_MAX, media: Infinity }; // media streams by range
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

// Debug mode. Off by default; staging turns it on via UPTELIER_DEBUG=1 in .env.
// Surfaced to the client through /api/hostname so debug-only UI (e.g. the
// terminal-open timing overlay) stays dormant in production. The client can also
// opt in per-device via ?debug=1 or localStorage, so this is the default, not a
// hard gate.
const DEBUG = (process.env.UPTELIER_DEBUG || '0') !== '0';

// Push notifications. Disabled by default so a fresh checkout doesn't
// silently start signing and sending pushes until the operator opts in.
// Toggle via PUSH_ENABLED=1 in .env once VAPID + subscriptions are tested.
const PUSH_ENABLED = (process.env.PUSH_ENABLED || '0') !== '0';
const PUSH_POLL_MS = parseInt(process.env.PUSH_POLL_MS || '5000', 10);
const pushManager = new PushManager({
  subject: process.env.VAPID_SUBJECT || undefined, // PushManager has the default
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
let statusTickInFlight = false;
let emptyPasses = 0;

// ---- window status ---------------------------------------------------------
// One pass over the windows every STATUS_POLL_MS: which are agents, what each
// is doing (lib/window-status.js), and which just started needing the user.
// /api/windows serves the result; the same pass sends the notifications, so
// the list and the lock screen can never disagree.
const STATUS_POLL_MS = parseInt(process.env.UPTELIER_STATUS_POLL_MS || '2000', 10);
const statusTracker = new windowStatus.StatusTracker();
const kindSwitchers = new Map();   // window key -> UptelTui.Switcher (screen-only detection)
const windowFiles = new Map();     // window key -> record/meta file names
const topics = new Map();          // window key -> { topic, topicSource } (lib/window-topic.js)
const projects = new Projects();   // folder -> its repository
const watched = new Set();         // shells to announce once when their output stops
const screenCwd = new ScreenFolders(); // folders read off the screen (Windows)

// A window made here, until the first pass sees it: window key ->
// { files, state }. Kept out of the tracker, whose first sighting of a window
// is a baseline that notifies nobody.
const justMade = new Map();
const records = new WindowRecords({
  backend,
  sessions: SESSIONS,
  dirs: () => { const d = transcript.sessionsDir(); return [d, windowMeta.metaDir(d), windowStatus.statusDir(d), ...(browserHook ? [signinRecords.browserDir(d)] : [])]; },
});
const RECORDS_PRUNE_MS = 24 * 3600 * 1000;
let recordsPruned = 0;
const paneFiles = (p) => windowFilesFor(p.session, p.index, [p]).files;

function windowFilesFor(session, index, panes) {
  const pane = (panes || []).find((x) => x.session === session && String(x.index) === String(index)) || null;
  const files = backend.localScrollback ? transcript.windowKeyFiles(session, index, null, backend.ns)
    : transcript.windowKeyFiles(session, index, pane && pane.paneId).filter((f) => f.startsWith('tmux_'));
  return { files, pid: pane && pane.pid ? Number(pane.pid) : 0 };
}

// The visible screen as rows of text (+ the cursor, where the engine knows).
// Rows below the last one with text are dropped: the readers look at the
// bottom of what is drawn, and a prompt on a tall, mostly empty screen (a
// fresh window's folder-trust question) must still be at the bottom.
async function screenState(session, index) {
  let s;
  if (typeof backend.screenState === 'function') s = await backend.screenState(session, index);
  else s = { lines: String((await backend.capturePane(session, index, {})) || '').replace(/\r/g, '').split('\n') };
  const lines = (s.lines || []).slice();
  while (lines.length && !String(lines[lines.length - 1]).trim()) lines.pop();
  return { ...s, lines };
}

// Which agent runs in the window, or null for a plain shell. The process
// tree answers where it can be read (macOS/Linux). Where it can't (Windows)
// the screen does: a shell prompt at the cursor means the agent has gone,
// whatever the launch record says.
// running: the agent the engine sees in front, where it can name one (Windows).
function windowAgent(key, w, screen, rows, running = null) {
  if (running) return running;
  const rec = agents.readRecord(w.files);
  if (rec && rec.agent) {
    const proc = agents.findAgentProcess(w.pid, rec.agent, rows);
    if (proc !== undefined) return agents.isStale(rec.rec, proc) ? (agents.detectAgentProcess(w.pid, rows) || null) : rec.agent;
  } else {
    const running = agents.detectAgentProcess(w.pid, rows);
    if (running !== undefined) return running;
  }
  const prev = statusTracker.get(key);
  const known = (rec && rec.agent) || (prev && prev.agent) || null;
  if (!screen || !screen.lines) return known;
  // A menu waiting for an answer or a working line is an agent's, whatever
  // the cursor sits on (the folder-trust prompt parks it on "> No, exit").
  const seen = windowStatus.readScreen(known || 'generic', screen.lines);
  if (known && (seen.prompt || seen.working)) return known;
  let sw = kindSwitchers.get(key);
  if (!sw) { sw = new UptelTui.Switcher(); kindSwitchers.set(key, sw); }
  const launching = rec && rec.rec && rec.rec.launch && Date.now() - (rec.rec.ts || 0) < agents.LAUNCH_GRACE_MS;
  sw.update(UptelTui.classify({
    lines: screen.lines, cursorRow: screen.cursorRow, cursorCol: screen.cursorCol, alt: !!screen.alt,
    launch: launching ? { agent: rec.agent, at: rec.rec.ts } : null,
  }));
  if (sw.kind === 'shell') {
    if (launching) return rec.agent;
    // Launched but never started a session (the trust prompt was declined):
    // nothing else would ever clear this record here.
    if (rec && rec.rec && rec.rec.launch && !rec.rec.session_id) transcript.forgetMapping(w.files);
    return null;
  }
  if (sw.kind === 'agent') return (rec && rec.agent) || (sw.agent && sw.agent !== 'generic' ? sw.agent : null) || (prev && prev.agent) || 'generic';
  return known;
}

// What a window is about. pids: its processes, where there is no tree.
function windowTopic(key, w, { agent, pid, rows, pids }) {
  if (!agent || w.locked) return topicOf({ agent: null });
  const folder = screenCwd.of(key, w);
  const project = projects.of(folder) || {};
  const customs = agents.customs();
  return topicOf({
    agent,
    session: agents.sessionName(agent, { rootPid: pid, rows, pids }),
    title: w.termTitle,
    host: os.hostname(),
    words: [path.basename(folder || ''), project.name, project.sub, ...customs.flatMap((c) => [c.id, c.label])],
    programs: customs.map((c) => c.word),
  });
}
function nameOfWindow(w, meta) {
  const key = `${w.session}:${w.index}`;
  if (meta === undefined) meta = windowMeta.read(transcript.sessionsDir(), windowFiles.get(key));
  return displayName(w, { title: meta && meta.title, topic: (topics.get(key) || {}).topic });
}

// What of all this is sent, to which device and when: lib/notifier.js. The times
// can be shortened for a test.
const msFrom = (name) => { const n = parseInt(process.env[name] || '', 10); return n >= 0 ? n : undefined; };
const notifier = new Notifier({
  push: pushManager,
  icon: () => iconColor.path('icon-192.png'),
  log: (m) => console.log(m),
  holdMs: msFrom('UPTELIER_NOTIFY_HOLD_MS'),
  remindMs: msFrom('UPTELIER_NOTIFY_REMIND_MS'),
  settleMs: msFrom('UPTELIER_NOTIFY_SETTLE_MS'),
});

// A session started by hand has no hook to bring its reply: it is read from the
// transcript, for a few seconds after the turn (the file can be a moment late).
const REPLY_WAIT_MS = 10000;
const REPLY_AGE_MS = 120000;
async function learnReply(key, state, at) {
  if (state.kind !== 'agent' || state.status !== 'done' || state.detail || state.question) return state;
  if (Date.now() - state.since > REPLY_WAIT_MS) return state;
  try {
    const r = await agents.lastReply(state.agent, at);
    // (An older one: this turn's is not written yet, or it had none.)
    if (r && r.at > state.since - REPLY_AGE_MS) return statusTracker.learn(key, r.text) || state;
  } catch (_) { /* no transcript to read */ }
  return state;
}

// tmux mirror (lib/tmux-mirror.js): with Uptelier handling the terminals
// itself (UPTELIER_ENGINE=native) on macOS/Linux, show them as a tmux session
// too when tmux is installed. UPTELIER_TMUX_MIRROR=0 turns it off, =1 says
// why when it can't run. Under the tmux engine the terminals already are tmux.
const TMUX_MIRROR_PREF = (process.env.UPTELIER_TMUX_MIRROR || 'auto').trim().toLowerCase();
let tmuxMirror = null;       // set once it is known to be usable
let tmuxMirrorNote = '';     // why not, said once
async function tmuxMirrorSetup() {
  const off = (why) => {
    if (why && TMUX_MIRROR_PREF !== 'auto' && tmuxMirrorNote !== why) console.warn(`tmux mirror: off (${why})`);
    tmuxMirrorNote = why || '';
    return null;
  };
  if (['0', 'off', 'false', 'no'].includes(TMUX_MIRROR_PREF)) return off('');
  if (engineName() !== 'native') return off('the terminals are tmux already');
  if (process.platform === 'win32') return off('no tmux on Windows');
  const m = new TmuxMirror({
    ns: backend.ns || process.env.UPTELD_NS || 'default',
    stateDir: backend.stateDir || process.env.UPTELD_STATE_DIR || undefined,
    tmux: process.env.UPTELIER_TMUX_BIN || 'tmux',
  });
  if (!(await m.available())) return off('tmux is not installed');
  // An older daemon would let the tmux side resize the phone's terminal.
  const can = await backend.hasFeature('passive-attach');
  if (can === null) return null; // no daemon yet: nothing to show, ask again
  if (!can) return off('upteld is older than this checkout; run `uptel upgrade`');
  if (!tmuxMirror) console.log(`tmux mirror: on (tmux attach -t ${require('./lib/tmux-mirror').mirrorName(m.ns, SESSIONS[0])})`);
  tmuxMirrorNote = '';
  return m;
}
let tmuxMirrorChecked = 0;
async function tmuxMirrorSync(windows) {
  // Usable or not can change (daemon upgraded, tmux installed): look again
  // now and then while it is off.
  if (!tmuxMirror && Date.now() - tmuxMirrorChecked > 5000) {
    tmuxMirrorChecked = Date.now();
    try { tmuxMirror = await tmuxMirrorSetup(); } catch (_) { tmuxMirror = null; }
  }
  if (!tmuxMirror) return;
  await tmuxMirror.sync(windows.map((w) => ({ session: w.session, index: w.index, title: nameOfWindow(w) })));
}

async function statusTick() {
  if (statusTickInFlight) return;
  statusTickInFlight = true;
  try {
    let windows;
    try {
      windows = (await backend.listWindows(SESSIONS)).filter((w) => !isHiddenWindow(w));
    } catch (err) {
      console.warn(`Status: listWindows failed: ${err.message}`);
      return;
    }
    // An engine that did not answer in time also says "no windows". Everything
    // known, and held to be sent, would go with them: believed when it stays so.
    if (windows.length) emptyPasses = 0;
    else if (windowFiles.size && ++emptyPasses < 3) return;
    let panes = [];
    try { panes = (await backend.listPanes()) || []; } catch (_) { /* no panes */ }
    await records.adopt(panes, paneFiles);
    if (Date.now() - recordsPruned > RECORDS_PRUNE_MS) {
      recordsPruned = Date.now();
      records.prune(panes, paneFiles);
    }
    const rows = await agents.processRows();
    const sessDir = transcript.sessionsDir();
    const canPush = PUSH_ENABLED && !pushFirstRun;
    const live = new Set();
    for (const w of windows) {
      const key = `${w.session}:${w.index}`;
      live.add(key);
      const wf = windowFilesFor(w.session, w.index, panes);
      windowFiles.set(key, wf.files);
      const prev = statusTracker.get(key);
      // A screen is read for anything that may be an agent; a window known to
      // be a shell on a platform with a process tree costs nothing.
      const maybeAgent = (process.platform === 'win32' && !w.atPrompt) || !!agents.readRecord(wf.files) || !!agents.detectAgentProcess(wf.pid, rows);
      let screen = null;
      if (maybeAgent) { try { screen = await screenState(w.session, w.index); } catch (_) { screen = null; } }
      let running = null, facts = null;
      if (process.platform === 'win32' && !w.atPrompt) {
        try { facts = await backend.paneFacts(w.session, w.index); running = facts && (await paneState(facts, { quiet: false })).agent; } catch (_) { /* gone, or can't say */ }
      }
      const agent = w.atPrompt ? null : windowAgent(key, wf, screen, rows, running);
      const viewed = nativeTerm.isViewed(w.session, w.index);
      // No live cwd for a ConPTY window: PowerShell's own prompt says where a
      // shell is, and an agent's hook record where it was started.
      if (process.platform === 'win32') {
        const r = agent && agents.readRecord(wf.files);
        screenCwd.note(key, w, { agent, recordCwd: (r && r.rec && typeof r.rec.cwd === 'string' && r.rec.cwd) || '', lines: (screen && screen.lines) || [] });
      }
      // "Tell me when it goes quiet": one announcement, then disarmed.
      const quiet = !agent && watched.has(key) && !!prev && prev.running && !w.isRunning;
      if (quiet || agent) watched.delete(key);
      const update = statusTracker.update(key, {
        agent,
        quiet,
        lines: screen ? screen.lines : null,
        doing: agent ? agents.sessionStatus(agent, { rootPid: wf.pid, rows, pids: facts && facts.pids }) : '',
        turnOver: () => agents.turnOver(agent, wf.files),
        running: w.isRunning,
        viewed,
        hook: agent ? windowStatus.readHook(sessDir, wf.files) : null,
        now: Date.now(),
      });
      const { entered } = update;
      const state = await learnReply(key, update.state, { rootPid: wf.pid, rows, pids: facts && facts.pids });
      justMade.delete(key);
      const meta = windowMeta.read(sessDir, wf.files);
      topics.set(key, windowTopic(key, w, { agent, pid: wf.pid, rows, pids: facts && facts.pids }));
      const name = nameOfWindow(w, meta);
      if (canPush) {
        // The bell still speaks for what the status can't see: a shell command
        // that rings when it ends, or an agent whose prompt no adapter reads.
        const rang = w.hasBell && !lastBellState.get(key) && (!prev || windowStatus.bellCounts(state));
        const where = w.path ? ` · ${path.basename(w.path)}` : '';
        notifier.observe(w, {
          state, entered, viewed, now: Date.now(),
          ringing: w.hasBell && windowStatus.bellCounts(state),
          text: () => windowStatus.notification(name, state),
          bell: rang ? {
            title: windowMeta.tidy(name, 60) || 'Uptelier',
            body: state.kind === 'shell' ? `Rang the bell${where}` : 'Wants your attention',
          } : null,
        });
      }
      lastBellState.set(key, w.hasBell);
    }
    statusTracker.prune(live);
    notifier.prune(live);
    notifier.tick(Date.now());
    for (const m of [lastBellState, kindSwitchers, windowFiles, watched, screenCwd, topics]) {
      for (const k of m.keys()) if (!live.has(k)) m.delete(k);
    }
    pushFirstRun = false;
    await tmuxMirrorSync(windows.filter((w) => !w.admin)); // tmux runs unelevated
  } catch (err) {
    // Called from a timer: a throw here would end the process.
    console.warn(`Status: tick failed: ${err.stack || err}`);
  } finally {
    statusTickInFlight = false;
  }
}

// Everything held in memory about the window that had this key.
function forgetWindow(key) {
  statusTracker.forget(key);
  notifier.forget(key);
  watched.delete(key);
  for (const m of [justMade, lastBellState, kindSwitchers, windowFiles, screenCwd, topics]) m.delete(key);
}

// A window as the client sees it: the engine's facts plus what the user
// called it and what it is doing.
function decorateWindow({ termTitle, ...w }) {
  const key = `${w.session}:${w.index}`;
  const made = justMade.get(key) || {};
  const meta = windowMeta.read(transcript.sessionsDir(), windowFiles.get(key) || made.files || []);
  const folder = screenCwd.of(key, w);
  return {
    ...w,
    path: folder,
    title: (meta && meta.title) || '',
    ...(topics.get(key) || topicOf({ agent: null })),
    project: projects.of(folder),
    description: (meta && meta.description) || '',
    watch: watched.has(key),
    ...windowStatus.publicState(statusTracker.get(key) || made.state),
  };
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

// Ensure UPLOAD_DIR exists at startup. Recursive so the parent .uptelier dir
// is created too. Failure is logged but non-fatal: the rest of the dashboard
// (terminals, keybar, bell alerts) keeps working; the upload endpoint returns
// 503 until the dir is writable.
let uploadsEnabled = true;
try {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
} catch (err) {
  uploadsEnabled = false;
  console.warn(`Uploads disabled — could not create UPLOAD_DIR ${UPLOAD_DIR}: ${err.message}`);
}

// Multer storage points directly at UPLOAD_DIR (not /tmp) to avoid EXDEV when
// /tmp is tmpfs and ~/.uptelier is on disk. Keeps the entire write on one
// filesystem — see image-upload.md "Storage path".
//
// Our own storage rather than multer's: that one leaves the file open and on
// disk when the phone drops off mid-upload.
const uploadStorage = {
  _handleFile(req, file, cb) {
    // Temporary name — finalized after the fileFilter has accepted the MIME
    // and we know the extension. Hex avoids any client-supplied bytes.
    const dest = path.join(UPLOAD_DIR, `tmp-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
    const out = fs.createWriteStream(dest, { mode: 0o600 });
    req.once('close', () => { if (!req.complete) out.destroy(); });
    pipeline(file.stream, out, (err) => {
      if (!err) return cb(null, { path: dest, size: out.bytesWritten });
      const drop = () => fs.unlink(dest, () => cb(err));
      if (out.closed) drop(); else out.once('close', drop); // it may still be opening
    });
  },
  _removeFile(req, file, cb) { fs.unlink(file.path, () => cb(null)); },
};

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
        // An unfinished upload is worth nothing once its request is over.
        if (st.mtimeMs < (name.startsWith('tmp-') ? Date.now() - 3600 * 1000 : cutoff)) {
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
// match the selected uptelier theme. Injected the same way. See terminal-theming.md.
const TERMINAL_THEME_JS = fs.readFileSync(path.join(__dirname, 'terminal-theme.js'), 'utf8');
const TERMINAL_THEME_SCRIPT = `<script>${TERMINAL_THEME_JS}</script>`;

// Expose the server debug flag to the injected iframe scripts so the
// soft-keyboard debug echo (touch-scroll.js, soft-keyboard-debug.md Fixture 2)
// stays off in production. Set UPTELIER_DEBUG=1 to enable on staging.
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
    console.warn(`Optional binary '${name}' not found in PATH — only needed for UPTELIER_TERM=ttyd; continuing.`);
    return null;
  }
}

const manager = new TtydManager({
  ttydPath: TTYD_PATH,
  portRangeStart: TTYD_PORT_START,
  fontSize: TTYD_FONT_SIZE,
});

// First-party terminal bridge (UPTELIER_TERM=native). Instantiated regardless
// of the flag (cheap), but only fed connections when the upgrade handler routes
// the native WebSocket path to it. noServer:true — we do the protocol upgrade
// ourselves in server.on('upgrade') so netguard runs first, same as the ttyd
// proxy path.
const nativeTerm = new NativeTermManager({ backend, sessionCwd: SESSION_CWD, ...(browserHook ? { opened: openedNow } : {}) });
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
// Which version answers, for an update to check (scripts/check-serving.js).
// Before the guard: that one has no identity to show and gets a 403.
const VERSION = { ...version.readCommit(__dirname), folder: version.tilde(__dirname), started: new Date().toISOString(), date: null };
version.commitDate(__dirname, VERSION.commit).then((d) => { VERSION.date = d; });
app.use((req, res, next) => {
  if (VERSION.commit && netguard.fromThisMachine(req)) res.setHeader(version.HEADER, VERSION.commit);
  next();
});
// Host/Origin validation first so everything — static assets, /api, the
// /term ttyd proxy — sits behind it.
// The HTML preview's sandboxed pages request their own files with Origin:
// null (see /preview below); nothing else may.
app.use(netguard.expressGuard(ALLOWED_HOSTS, REQUIRED_TS_USER, { nullOriginPath: /^\/preview\/[A-Za-z0-9_-]{32}\// }));
// What may run in this origin, and who may frame it: lib/page-csp.js. ttyd's
// own page (UPTELIER_TERM=ttyd) is one big inline script.
const { pageCsp, FRAMES: FRAMES_CSP } = require('./lib/page-csp');
const publicDir = path.join(__dirname, 'public');
// The icon's color, which tells this computer from the user's others.
const iconColor = require('./lib/icon-color').createIconColor(transcript.settingsDir());
const page = require('./lib/page').createPage(publicDir, { iconColor });
const cspFor = pageCsp(publicDir, page);
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', TERM_BACKEND === 'ttyd' && /^\/term\//.test(req.path) ? FRAMES_CSP : cspFor(req.path));
  next();
});
// 256kb (vs the 100kb default) leaves headroom above the /api/paste text cap
// (MAX_PASTE_LEN, 100KB) so a full grabbed prompt isn't rejected by the body
// parser before our own length check returns a clean 400. Other routes keep
// their own stricter length validation, so the larger ceiling doesn't loosen them.
app.use(express.json({ limit: '256kb' }));
// Gzip the text assets first (xterm.js is ~0.5MB raw; a phone on a long, lossy
// tailnet path failed to fetch it). Falls through to express.static otherwise.
const staticGzip = require('./lib/static-gzip');
app.use(page.serve);
app.get('/manifest.webmanifest', (req, res) => {
  res.set('Cache-Control', 'public, max-age=0').type('application/manifest+json').send(iconColor.manifest(path.join(publicDir, 'manifest.webmanifest')));
});
app.use(staticGzip(publicDir, { versionOf: page.versionOf }));
app.use(express.static(publicDir, {
  cacheControl: false, // set below, same policy as the gzip path
  setHeaders: (res) => res.setHeader('Cache-Control', staticGzip.cacheControlFor(res.req, page.versionOf)),
}));

// Administrator terminals stay shut to a browser that has not given the
// passphrase, whatever the route (the WebSocket checks in 'upgrade').
const adminAllows = (req) => !!adminTerminals && adminTerminals.allows(cookieOf(req));
app.use((req, res, next) => {
  if (!adminTerminals || !namesAdmin(req.url, req.body) || adminAllows(req)) return next();
  res.status(423).json({ error: 'Administrator terminals are locked', code: 'ADMIN_LOCKED' });
});
app.get('/api/elevated', async (req, res) => {
  if (!adminTerminals) return res.json({ available: false });
  let running = true;
  try { await adminTerminals.backend._ctl(false); } catch (_) { running = false; }
  res.json({ available: true, running, unlocked: adminAllows(req), session: ADMIN_SESSION });
});
app.post('/api/elevated/unlock', async (req, res) => {
  if (!adminTerminals) return res.status(404).json({ error: 'Administrator terminals are not set up on this machine' });
  const pass = req.body && req.body.passphrase;
  if (typeof pass !== 'string' || !pass || pass.length > 1024) return res.status(400).json({ error: 'Type the passphrase' });
  try {
    const id = await adminTerminals.unlock(pass);
    const https = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
    res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict${https ? '; Secure' : ''}`);
    res.json({ ok: true, idleMs: adminTerminals.idleMs });
  } catch (e) {
    const status = { EBADPASS: 401, EWAIT: 429, ENOPASS: 409 }[e.code] || 503;
    res.status(status).json({
      error: e.code === 'EBADPASS' ? 'Wrong passphrase' : e.code === 'ENOTRUNNING' ? 'The administrator service is not running on the machine' : e.message,
      code: e.code,
    });
  }
});
app.post('/api/elevated/lock', async (req, res) => {
  if (adminTerminals) await adminTerminals.lock();
  res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
  res.json({ ok: true });
});

// Validate session name against configured sessions
function validateSession(session) {
  return SESSIONS.includes(session);
}

// Validate window index is a non-negative integer
function validateIndex(index) {
  const n = parseInt(index, 10);
  return !isNaN(n) && n >= 0 && String(n) === String(index);
}

// The engine refused something for a window. Usually the window has just ended,
// which is no fault of the server; the engine's own message is for the rest.
async function engineFailed(res, session, index, message) {
  const wins = await backend.listWindows([session]).catch(() => null);
  if (wins && !wins.some((w) => w.index === Number(index))) return res.status(404).json({ error: 'That terminal has ended' });
  return res.status(500).json({ error: message });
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
  jailed(req, res, session, index, requestedRoot, rel, fn).catch((err) => {
    if (res.headersSent) return res.destroy();
    if (!err.status) console.error(`${req.method} ${req.path}: ${err.stack || err}`);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong reading this folder' });
  });
}
async function jailed(req, res, session, index, requestedRoot, rel, fn) {
  const paneRoot = await windowCwd(session, index);
  if (!paneRoot) return res.status(404).json({ error: 'Working directory not found' });
  let root = paneRoot;
  // A non-default root must be one this window is allowed to browse — its
  // live pane cwd or one of the repo's git worktrees. The allowlist is
  // recomputed here from the live paneRoot so a client can never widen the
  // jail by supplying an arbitrary path.
  if (requestedRoot && requestedRoot !== paneRoot) {
    if (filebrowser.needsNetwork(requestedRoot, [paneRoot])
        || !(await worktrees.isAllowedRoot(requestedRoot, paneRoot,
          { gitEnabled: FILEBROWSER_WORKTREES, denyConfig: fbDenyConfig }))) {
      return res.status(403).json({ error: 'Invalid root' });
    }
    root = requestedRoot;
  }
  await fn(root, rel);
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
    return fn(abs, root);
  });
}

// Settings shows this: it tells one copy of Uptelier from another.
app.get('/api/version', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ ...VERSION, machine: os.hostname(), port: PORT });
});

// The color of the app's icon on this computer (lib/icon-color.js).
app.get('/api/icon-color', (req, res) => { res.set('Cache-Control', 'no-store').json(iconColor.list()); });
app.post('/api/icon-color', (req, res) => {
  try {
    iconColor.set(req.body && req.body.color);
    res.json(iconColor.list());
  } catch (e) {
    if (!e.status) console.error('Icon color:', e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'The color could not be saved on this computer' });
  }
});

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
    // Pass-through engines (upteld) feed the browser terminal's scrollback,
    // so the client scrolls it locally rather than asking for copy-mode.
    localScrollback: !!backend.localScrollback,
    // What the browser's terminal has to know about Windows' console, or null.
    windowsPty: windowsPty(),
    tools: tools.publicList(toolRegistry()),
    // tmux session names that show these terminals (tmux mirror), if any.
    tmuxMirror: tmuxMirror ? tmuxMirror.names : [],
    // Where a new terminal starts unless the user picks another folder.
    sessionCwd: SESSION_CWD,
    // Whether notifications can be had here, so the client need not ask for a
    // key and get a refusal.
    push: PUSH_ENABLED,
    // Custom agents (~/.uptelier/agents.json): how to read their screens.
    // No launch commands here; those stay in the registry.
    agents: agents.customs().map((c) => c.client),
  });
});

// How much each agent has left (lib/agent-usage.js): what is known now, and
// whether more is coming. Agents inside WSL have sign-ins of their own.
const agentUsage = new AgentUsage({ dir: path.join(transcript.settingsDir(), 'usage') });
app.get('/api/agent-usage', (req, res) => {
  const off = process.env.UPTELIER_USAGE === '0' || engineName() === 'wsl';
  res.set('Cache-Control', 'no-store').json(off ? { usage: {}, pending: false } : agentUsage.get([...toolRegistry().values()]));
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

// Push notifications. All of these answer 503 when PUSH_ENABLED is off; the
// client knows from /api/hostname and doesn't ask.
function pushDisabled(res) {
  return res.status(503).json({ error: 'Push notifications disabled' });
}
// Speaking messages (lib/speech.js): an add-on, nothing of it is here until it
// is asked for in Settings.
const { Speech, MAX_SECONDS: SPEECH_SECONDS } = require('./lib/speech');
const speech = new Speech({ dir: path.join(transcript.settingsDir(), 'speech'), off: process.env.UPTELIER_SPEECH === '0' });
const speechRoute = (does) => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json((await does(req)) || { ok: true }); } catch (e) {
    if (!e.status) console.error('Speech:', e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong with the speech model' });
  }
};
const speechModel = (req) => String((req.body && req.body.model) || '');
app.get('/api/speech', speechRoute(() => speech.status()));
app.get('/api/speech/ready', speechRoute(() => speech.ready()));
app.post('/api/speech/install', speechRoute((req) => speech.install(speechModel(req))));
app.post('/api/speech/check', speechRoute(() => speech.check()));
app.post('/api/speech/cancel', speechRoute(() => speech.cancel()));
app.post('/api/speech/use', speechRoute((req) => speech.use(speechModel(req))));
app.post('/api/speech/remove', speechRoute((req) => speech.remove(speechModel(req))));
app.post('/api/speech/words', speechRoute((req) => speech.setWords(String((req.body && req.body.words) || ''))));
app.post('/api/speech/warm', speechRoute(() => speech.warm()));
app.post('/api/speech/transcribe', express.raw({ type: 'application/octet-stream', limit: (SPEECH_SECONDS + 5) * 96000 }), speechRoute(async (req) => {
  if (!Buffer.isBuffer(req.body)) throw Object.assign(new Error('No recording'), { status: 400 });
  return { text: await speech.transcribe(req.body, +req.query.rate, String(req.query.hint || '').slice(0, 100)) };
}));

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
// What a device wants to hear of: its level, its mute lists, and whether muted
// means silent (lib/notifier.js). Keyed by the subscription's endpoint URL — the same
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
  if (body.level !== undefined) {
    if (typeof body.level !== 'string' || !Object.hasOwn(NOTIFY_LEVELS, body.level)) {
      return res.status(400).json({ error: `level: one of ${Object.keys(NOTIFY_LEVELS).join(', ')}` });
    }
    patch.level = body.level;
  }
  if (body.muteAll !== undefined) {
    if (typeof body.muteAll !== 'boolean') return res.status(400).json({ error: 'muteAll: true or false' });
    patch.muteAll = body.muteAll;
  }
  const result = pushManager.setMutes(body.endpoint, patch);
  if (!result) return res.status(404).json({ error: 'No subscription for that endpoint' });
  res.json(result);
});

// The app on this device has put this number on its icon. The server lowers it
// when that is over while the app is closed (lib/notifier.js).
app.post('/api/push/badge', (req, res) => {
  if (!PUSH_ENABLED) return pushDisabled(res);
  const { endpoint, count } = req.body || {};
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) {
    return res.status(400).json({ error: 'endpoint required in body (https URL)' });
  }
  if (!Number.isInteger(count) || count < 0 || count > 9999) return res.status(400).json({ error: 'count: a whole number' });
  if (!pushManager.setBadge(endpoint, count)) return res.status(404).json({ error: 'No subscription for that endpoint' });
  res.json({ ok: true });
});

// Test endpoint — fan out a hand-crafted payload to every subscription.
// Useful for verifying VAPID + SW + push service delivery end-to-end
// without waiting for a real bell. Remove or gate this once bell-transition
// pushes are wired up.
app.post('/api/push/test', async (req, res) => {
  if (!PUSH_ENABLED) return pushDisabled(res);
  const result = await pushManager.fanout({
    title: (req.body && req.body.title) || 'Uptelier test',
    body: (req.body && req.body.body) || 'If you see this, push notifications are working.',
    tag: 'uptelier-test',
    icon: iconColor.path('icon-192.png'),
    data: { test: true },
  });
  res.json(result);
});

// Dev live-reload: SSE endpoint + fs.watch on public/.
// A save that changes the page (or a script or style sheet it names) tells every
// connected client its new version; the client picks the moment to reload.
const reloadClients = new Set();
const versionEvent = (known = true) => {
  try {
    const { version, told } = page.read();
    // Pages from before they knew their own version take the first one they hear
    // for it. So they hear two, and load themselves again when nothing is lost.
    // (Not if they would get such a page again: the folder is on an old version.)
    return `${known || !told ? '' : 'event: version\ndata: old\n\n'}event: version\ndata: ${version}\n\n`;
  } catch (_) { return ''; }
};
app.get('/api/reload-events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  res.write(`retry: 1000\n\n${versionEvent(req.query.v !== undefined)}`);
  reloadClients.add(res);
  req.on('close', () => reloadClients.delete(res));
});

// By content: on Windows, libuv's directory watcher also reports last-ACCESS
// updates, so merely serving a file (reading it) fired a reload of every open
// page mid-session (#146).
let reloadTimer = null;
let lastVersion = versionEvent();
fs.watch(publicDir, () => {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    const now = versionEvent();
    if (!now || now === lastVersion) return;
    lastVersion = now;
    for (const c of reloadClients) c.write(now);
  }, 100);
});

app.get('/api/windows', async (req, res) => {
  const windows = await backend.listWindows(SESSIONS);
  const open = adminAllows(req);
  await projects.ready(windows.map((w) => screenCwd.of(`${w.session}:${w.index}`, w)));
  res.json(windows.filter((w) => !isHiddenWindow(w)).map((w) => {
    // A device that has not unlocked them sees that they exist, not what is in them.
    if (w.session === ADMIN_SESSION && !open) {
      return { session: w.session, index: w.index, uid: w.uid, name: w.name, title: '', topic: '', topicSource: '', project: null, description: '', path: '', hasBell: false, isRunning: false, lastActivity: w.lastActivity, admin: true, locked: true, kind: 'shell', status: 'shell' };
    }
    return { ...decorateWindow(w), ...(w.admin ? { locked: false } : {}) };
  }));
});

// Name a window: a free-text title and description, kept by Uptelier (the
// engine's own window name is untouched). Either field may be omitted; an
// empty title falls back to the engine's name.
app.patch('/api/window/:session/:index', async (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  const body = req.body || {};
  // watch: tell me once when this shell's output stops (kept in memory).
  if (body.watch !== undefined) {
    if (body.watch) watched.add(`${session}:${Number(index)}`); else watched.delete(`${session}:${Number(index)}`);
    if (body.title === undefined && body.description === undefined) return res.json({ ok: true, watch: !!body.watch });
  }
  const patch = {};
  for (const k of ['title', 'description']) {
    if (body[k] === undefined) continue;
    if (typeof body[k] !== 'string' || body[k].length > 2000) return res.status(400).json({ error: `Invalid ${k}` });
    patch[k] = body[k];
  }
  const wins = await backend.listWindows([session]);
  if (!wins.some((w) => String(w.index) === String(index))) return res.status(404).json({ error: 'No such window' });
  const w = await chatWindow(session, index);
  const meta = windowMeta.write(transcript.sessionsDir(), w.files, patch);
  if (!meta) return res.status(500).json({ error: 'Could not save' });
  windowFiles.set(`${session}:${index}`, w.files);
  res.json({ ok: true, title: meta.title, description: meta.description });
});

// Create a new tmux window and launch the selected tool in it. The client
// sends a `tool` id; the id -> command mapping lives in the server-side
// registry (strict allowlist), so no raw command ever crosses the wire.
// upteld reuses window indices, and a window can die without the kill route
// (daemon restart, the shell exiting): drop any transcript record left at the
// new window's key, then write the launch's own (#144). -> the key files.
function newWindowKeyFiles(session, made) {
  if (!made || !Number.isInteger(made.index)) return [];
  if (backend.localScrollback) return transcript.windowKeyFiles(session, made.index, null, backend.ns);
  return transcript.windowKeyFiles(session, made.index, made.paneId).filter((f) => f.startsWith('tmux_'));
}

// ---- shells ----------------------------------------------------------------
// The shells a new terminal can open with (lib/shells.js), as this engine can
// run them. The first is what a window gets when none is asked for.
const shellRegistry = new ShellRegistry();
async function windowShells() {
  const found = (await shellRegistry.list())
    .map((s) => (typeof backend.adaptShell === 'function' ? backend.adaptShell(s) : s)).filter(Boolean);
  const own = backend.shell && backend.shell.cmd ? shellName(backend.shell.cmd) : null; // UPTELIER_UPTELD_SHELL
  const i = own ? found.findIndex((s) => s.cmd && shellName(s.cmd) === own) : 0;
  if (i < 0) return [{ id: 'default', label: own, cmd: '', args: [], syntax: syntaxOf(own) }, ...found];
  return i ? [found[i], ...found.slice(0, i), ...found.slice(i + 1)] : found;
}
function shellName(cmd) { return path.win32.basename(String(cmd)).toLowerCase().replace(/\.exe$/, ''); }

app.get('/api/shells', async (req, res) => {
  try { res.json({ shells: publicShells(await windowShells()) }); } catch (e) { res.status(500).json({ error: e.message }); }
});

// A folder the user named for a new terminal: "~" expands, it must be
// absolute and an existing directory. -> { dir } or { error }.
// shares: folders already in use; a Windows network folder must be on the
// same share as one of them, unless null (the user asked for that folder).
async function resolveStartDir(raw, shares) {
  let p = String(raw == null ? '' : raw).trim();
  // eslint-disable-next-line no-control-regex
  if (!p || p.length > 1024 || /[\u0000-\u001f"]/.test(p)) return { error: 'Invalid folder' };
  const home = os.homedir();
  if (p === '~') p = home;
  else if (/^~[\\/]/.test(p)) p = path.join(home, p.slice(2));
  if (!path.isAbsolute(p)) return { error: 'The folder must be a full path' };
  const share = filebrowser.networkShare(p);
  if (share === 'device' || (shares && !/^wsl\.localhost\\/.test(share || '') && filebrowser.needsNetwork(p, shares))) {
    return { error: 'Network folders can\'t be opened here' };
  }
  try {
    let real = await fs.promises.realpath(p);
    if (filebrowser.lostDrive(p, real)) real = filebrowser.keepDrive(p, real, await fs.promises.realpath(path.parse(path.resolve(p)).root));
    if (!(await fs.promises.stat(real)).isDirectory()) return { error: 'Not a folder' };
    return { dir: real };
  } catch (_) {
    return { error: 'No such folder' };
  }
}

// The folders inside a folder, for choosing where a new terminal starts.
// Names only, never files. Anyone who can reach this can already open a
// shell here, so it shows no more than `ls` would.
app.get('/api/dirs', async (req, res) => {
  const asked = String(req.query.path || SESSION_CWD);
  const shares = [SESSION_CWD, os.homedir()];
  if (filebrowser.networkShare(asked)) shares.push(...(await backend.listWindows(SESSIONS)).map((w) => w.path || ''));
  const r = await resolveStartDir(asked, shares);
  if (r.error) return res.status(400).json({ error: r.error });
  let entries;
  try { entries = await fs.promises.readdir(r.dir, { withFileTypes: true }); } catch (err) {
    return res.status(403).json({ error: 'Cannot read that folder' });
  }
  const hidden = req.query.hidden === '1';
  const dirs = [];
  for (const e of entries) {
    if (!hidden && e.name.startsWith('.')) continue;
    let isDir = e.isDirectory();
    if (!isDir && e.isSymbolicLink()) {
      try { isDir = (await fs.promises.stat(path.join(r.dir, e.name))).isDirectory(); } catch (_) { isDir = false; }
    }
    if (isDir) dirs.push(e.name);
  }
  dirs.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  const parent = path.dirname(r.dir);
  res.json({
    path: r.dir,
    parent: parent !== r.dir ? parent : null,
    home: os.homedir(),
    sep: path.sep,
    repo: fs.existsSync(path.join(r.dir, '.git')),
    dirs: dirs.slice(0, 500),
    more: dirs.length > 500,
  });
});

// ---- from phone to desk and back --------------------------------------------
// How to be in this terminal from the computer itself.
const uptelOnPath = (() => {
  const { which } = require('./lib/shells');
  return !!which('uptel');
})();
app.get('/api/handoff/:session/:index', (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  const m = tmuxMirror && session !== ADMIN_SESSION ? require('./lib/tmux-mirror').mirrorName(tmuxMirror.ns, session) : null;
  const commands = handoff.desktopCommands({
    engine: engineName(), session, index, ns: backend.ns, stateDir: backend.stateDir || process.env.UPTELD_STATE_DIR || null, distro: backend.distro, admin: session === ADMIN_SESSION,
    mirror: m, uptelOnPath,
  });
  // A page opened as localhost can't be opened from a phone; name the machine.
  const host = [...ALLOWED_HOSTS.hosts].find((h) => /\.ts\.net$/.test(h)) || null;
  const publicUrl = process.env.UPTELIER_PUBLIC_URL
    || (host ? (BIND_HOST === '127.0.0.1' ? `https://${host}` : `http://${host}:${PORT}`) : null);
  res.json({ hostname: os.hostname(), user: os.userInfo().username, commands, publicUrl });
});

// The id of the session in a window, to name it to another agent.
// message: the one that Claude sessions elsewhere can send a message to.
app.get('/api/session-id/:session/:index', async (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  res.set('Cache-Control', 'no-store');
  const { rec, hint } = await chatRecord(session, index);
  const id = rec && rec.rec && typeof rec.rec.session_id === 'string' ? rec.rec.session_id : null;
  res.json({ agent: hint || null, id, message: (id && rec.agent === 'claude' && agents.AGENTS.claude.remoteIdOf(id)) || null });
});

// Agent conversations on this computer, wherever they were started.
app.get('/api/agent-sessions', async (req, res) => {
  try {
    const list = handoff.recentSessions({ limit: 40 });
    // Which of them an Uptelier terminal already shows.
    const open = new Map();
    const wins = (await backend.listWindows(SESSIONS)).filter((w) => !isHiddenWindow(w) && !w.admin);
    let panes = [];
    try { panes = (await backend.listPanes()) || []; } catch (_) { /* none */ }
    for (const w of wins) {
      const wf = windowFilesFor(w.session, w.index, panes);
      const rec = agents.readRecord(wf.files);
      if (rec && rec.map && rec.map.sessionId) open.set(rec.map.sessionId, { session: w.session, index: w.index });
    }
    res.json({ sessions: list.map((s) => ({ ...s, window: open.get(s.id) || null, gone: !!s.cwd && !fs.existsSync(s.cwd) })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/session/:session', async (req, res) => {
  const { session } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  const body = req.body || {};
  if (body.name != null && typeof body.name !== 'string') return res.status(400).json({ error: 'Invalid name' });
  const name = body.name ? body.name.replace(/[^a-zA-Z0-9_.-]/g, '-') : 'new';
  // Resolve which command to launch:
  //   1. new client: a `tool` id -> registry command (allowlist-validated).
  //   2. legacy client: no `tool`, `shell:true` -> shell only, else claude.
  let cmd;
  if (body.tool != null) {
    const reg = toolRegistry();
    if (!tools.hasTool(reg, body.tool)) {
      return res.status(400).json({ error: 'Invalid tool' });
    }
    cmd = tools.commandFor(reg, body.tool);
  } else if (body.shell) {
    cmd = '';
  } else {
    cmd = tools.commandFor(TOOL_REGISTRY, 'claude');
  }
  // Continue a conversation started elsewhere: its own folder, its own id.
  let resumeDir = null;
  if (body.resume != null) {
    const known = handoff.recentSessions({ limit: 200, days: 365 }).find((x) => x.id === body.resume);
    cmd = known && handoff.resumeCommand(tools.commandFor(toolRegistry(), 'claude') || 'claude', known.id);
    if (!cmd) return res.status(404).json({ error: 'That conversation is no longer on this machine' });
    resumeDir = known.cwd;
    body.tool = 'claude';
  }
  // An empty command means "shell only": open the window, send nothing.
  // Where it starts: the folder the user chose, else the server's default.
  let startDir = SESSION_CWD;
  if (resumeDir || (body.cwd != null && body.cwd !== '')) {
    const r = await resolveStartDir(resumeDir || body.cwd, null);
    if (r.error) return res.status(400).json({ error: `${r.error}: ${String(body.cwd).slice(0, 200)}` });
    startDir = r.dir;
  }
  // Which shell the window runs. None named: the engine's own default.
  const shells = await windowShells().catch(() => []);
  let shell = null;
  if (body.shellId != null && body.shellId !== '') {
    shell = shells.find((s) => s.id === body.shellId);
    if (!shell) return res.status(400).json({ error: 'That shell is not available on this machine' });
  }
  const typedInto = shell || shells[0] || null;
  // The hook files are this system's: an agent inside a WSL distro can't run
  // them, so its chat view reads the screen. Nor does an administrator window
  // get them: files any program of this user can edit must not run elevated.
  const elevated = session === ADMIN_SESSION;
  const elsewhere = (typedInto && typedInto.wsl) || elevated;
  const l = cmd ? agents.launch(cmd, elsewhere ? {} : LAUNCH_SETTINGS,
    { local: !elsewhere, cwd: startDir, tool: body.tool || null, syntax: typedInto ? typedInto.syntax : null }) : null;
  const launch = l ? l.line : null;
  const opts = { name, cwd: startDir };
  if (shell && shell.cmd) opts.shell = shell;
  if (!elevated && backend.localScrollback && Object.keys(PANE_ENV).length) opts.env = { ...PANE_ENV };
  try {
    if (!elevated && browserHook) opts.env = { ...opts.env, ...signinRecords.envFor(browserHook, await signinRecords.oldBrowser((name) => backend.inheritedEnv(session, name))) };
    const fresh = !(await backend.hasSession(session));
    const made = await (fresh ? backend.newSession(session, opts) : backend.newWindow(session, opts));
    const keys = newWindowKeyFiles(session, made);
    transcript.forgetMapping(keys);
    // A reused index must not inherit the last window's name or status.
    windowMeta.forget(transcript.sessionsDir(), keys);
    windowStatus.forgetHook(transcript.sessionsDir(), keys);
    signinRecords.forget(transcript.sessionsDir(), keys);
    const given = {};
    if (typeof body.title === 'string') given.title = body.title.slice(0, 2000);
    if (typeof body.description === 'string') given.description = body.description.slice(0, 2000);
    if (given.title || given.description) windowMeta.write(transcript.sessionsDir(), keys, given);
    if (l && l.record) agents.writeRecord(keys, { ...l.record, launch: true });
    const index = made && Number.isInteger(made.index) ? made.index : null;
    if (index !== null) {
      const key = `${session}:${index}`;
      forgetWindow(key);
      const agent = (l && l.record && l.record.agent) || null;
      justMade.set(key, { files: keys, state: agent ? { kind: 'agent', agent, status: 'idle', since: Date.now() } : null });
    }
    if (launch) backend.sendKeys(index === null ? `${session}:${name}` : `${session}:${index}`, launch, 'Enter');
    res.json({ ok: true, session, index });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Kill a tmux window
app.delete('/api/session/:session/:index', async (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  const gone = await chatWindow(session, index).catch(() => ({ files: [] }));
  backend.killWindow(session, index).then(
    () => {
      windowMeta.forget(transcript.sessionsDir(), gone.files);
      windowStatus.forgetHook(transcript.sessionsDir(), gone.files);
      signinRecords.forget(transcript.sessionsDir(), gone.files);
      forgetWindow(`${session}:${Number(index)}`);
      // upteld reuses window indices: don't let a later window inherit this
      // one's transcript (#144). tmux pane ids are never reused.
      transcript.forgetMapping(transcript.windowKeyFiles(session, index, null, backend.ns));
      res.json({ ok: true });
    },
    (err) => engineFailed(res, session, index, err.message),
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
  // Confirm ttyd actually came up before handing the port back — otherwise a
  // ttyd that crashes on launch (e.g. the libwebsockets/ttyd ABI skew) would
  // just leave the client with a blank terminal iframe and no error. See
  // scripts/doctor.sh for the standalone preflight that checks the same thing.
  const ready = await manager.open(session, idx);
  if (!ready.ok) {
    console.error(`ttyd not ready for ${session}:${idx}: ${ready.error}`);
    return res.status(502).json({ error: ready.error });
  }
  res.json({ port: ready.port });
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
    return backend.sendKeys(target, 'PageUp');
  },
  'scroll-down': (target) => {
    return backend.sendKeys(target, 'PageDown');
  },
  'scroll-exit': (target) => {
    // `-X cancel` is tmux's canonical "leave copy-mode", and nothing at all
    // when the pane isn't in it. No Escape: the page can be wrong about the
    // mode, and an agent takes Escape as "stop".
    return backend.sendCopyCommand(target, 'cancel');
  },
  'copy-cancel': (target) => {
    // Leave copy-mode from any entry point (swipe, wheel-via-mouse, manual) and
    // snap back to the live tail. `cancel` is the canonical copy-mode exit; when
    // the pane isn't in a mode it's a harmless no-op ("not in a mode") that sends
    // no key to the app. So it's safe to fire
    // unconditionally — the native client can't reliably know when the
    // engine's own mouse handling put the pane into copy-mode.
    return backend.sendCopyCommand(target, 'cancel');
  },
  'line-up': (target) => {
    backend.enterCopyMode(target);
    // `scroll-up` moves the VIEWPORT up a line; a bare `Up` only moves the copy
    // cursor and doesn't scroll until the cursor reaches the top edge (the
    // "cursor moves but the screen doesn't" swipe bug).
    return backend.sendCopyCommand(target, '-N', '3', 'scroll-up');
  },
  'line-down': (target) => {
    // `scroll-down` scrolls the viewport; a no-op when not in copy-mode (vs a
    // bare `Down` which would leak arrow keys to the app on a downward swipe).
    return backend.sendCopyCommand(target, '-N', '3', 'scroll-down');
  },
  // Phase 1: keys missing from mobile soft keyboards.
  'key-esc':    (t) => backend.sendKeys(t, 'Escape'),
  'key-tab':    (t) => backend.sendKeys(t, 'Tab'),
  'key-enter':  (t) => backend.sendKeys(t, 'Enter'),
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
  const handler = Object.hasOwn(ALLOWED_ACTIONS, action) ? ALLOWED_ACTIONS[action] : null;
  if (!handler) {
    return res.status(400).json({ error: 'Invalid action' });
  }
  // Answered when it has been typed: what the caller does next comes after it.
  Promise.resolve(handler(`${session}:${index}`)).then(() => res.json({ ok: true }));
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
  Promise.resolve(backend.sendLiteral(`${session}:${index}`, text)).then(() => res.json({ ok: true }));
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
  }, () => engineFailed(res, session, index, 'capture failed'));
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
// The window's record files (upteld: session:index; tmux: pane id too) and
// its pane's root pid, for the routes below.
async function chatWindow(session, index) {
  let pane = null;
  try {
    const panes = await backend.listPanes();
    pane = (panes || []).find((x) => x.session === session && String(x.index) === String(index)) || null;
    if (pane) await records.adopt([pane], paneFiles);
  } catch (_) { /* no panes */ }
  const files = backend.localScrollback ? transcript.windowKeyFiles(session, index, null, backend.ns)
    : transcript.windowKeyFiles(session, index, pane && pane.paneId).filter((f) => f.startsWith('tmux_'));
  return { files, pid: pane && pane.pid ? Number(pane.pid) : 0 };
}

// The window's agent record, dropped when the pane's process tree shows the
// agent has exited (it went back to the shell): its transcript is history
// then, and the chat view must show the live screen (#144).
async function chatRecord(session, index) {
  const w = await chatWindow(session, index);
  const rows = await agents.processRows();
  let pids = null;
  if (!rows && backend.localScrollback) { try { pids = ((await backend.paneFacts(session, index)) || {}).pids; } catch (_) { /* gone */ } }
  agents.linkRunning(w.files, { rootPid: w.pid, rows, pids });
  const rec = agents.readRecord(w.files);
  // No record (an agent started by hand), or one whose agent has gone: say
  // which agent, if any, runs under the pane now, for the composer.
  const running = () => agents.detectAgentProcess(w.pid, rows) || null;
  if (!rec || !rec.agent) return { w, rec: null, hint: running() };
  const proc = agents.findAgentProcess(w.pid, rec.agent, rows);
  if (agents.isStale(rec.rec, proc)) {
    return { w, rec: null, hint: running(), ended: true };
  }
  return { w, rec, hint: rec.agent };
}

// Chat view transcript mode (#144): the conversation of the agent running in
// a window, as display events, from `offset` of its transcript (bytes for
// JSONL transcripts, messages for Gemini and OpenCode). offset omitted or -1 =
// first load (the tail). `sid` is the session the client has rendered; a
// different one (after /clear or resume) restarts it with reset:true.
// available:false = no transcript known for this window (not an agent, an
// agent started by hand, or one that has exited); `agent` then still names
// the agent when the window was launched as one.
app.get('/api/chat/:session/:index', async (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  res.set('Cache-Control', 'no-store');
  const { w, rec, hint, ended } = await chatRecord(session, index);
  // ?gone=1: the phone has seen the shell's prompt back, with no agent on
  // screen, on two polls in a row. Where the process tree can't be read
  // (Windows) a record never looks stale: a linked one has no SessionEnd to
  // remove it, and an agent that crashed never ran its SessionEnd. Drop it,
  // unless a launch is still starting (its record is written first).
  const launching = rec && rec.rec && rec.rec.launch && Date.now() - (rec.rec.ts || 0) < agents.LAUNCH_GRACE_MS;
  // Not for a page load: a link on any website can cause one.
  if (rec && rec.rec && !launching && req.query.gone === '1' && req.headers['sec-fetch-mode'] !== 'navigate') {
    transcript.forgetMapping(w.files);
    return res.json({ available: false, agent: null, ended: true });
  }
  if (!rec || !rec.map) return res.json({ available: false, agent: hint || null, ended: !!ended });
  const map = rec.map;
  const sid = typeof req.query.sid === 'string' ? req.query.sid : '';
  let offset = parseInt(req.query.offset, 10);
  const switched = sid !== '' && sid !== map.sessionId;
  if (!Number.isFinite(offset) || switched) offset = -1;
  const r = await agents.get(rec.agent).readEvents(map.path, offset);
  res.json({
    available: true,
    agent: rec.agent,
    sid: map.sessionId,
    // For relative names in a message that doesn't say where it was written.
    ...(offset < 0 || r.reset ? { cwd: agents.sessionCwd(rec.agent, map.path) } : {}),
    offset: r.offset,
    events: r.events,
    truncatedHead: r.truncatedHead,
    reset: switched || r.reset,
    more: !r.pending && r.offset < r.size, // a big backlog: poll again at once
  });
});

// Slash commands for an agent window's composer: the full list, since the
// menu an agent draws is truncated past use on a phone. ?agent= names the
// agent when the window has no record (detected on screen by the client).
app.get('/api/chat/:session/:index/commands', async (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  res.set('Cache-Control', 'no-store');
  const { rec } = await chatRecord(session, index);
  const asked = typeof req.query.agent === 'string' ? req.query.agent : null;
  const want = asked && agents.get(asked) ? asked : null;
  // An agent we have no list for: its own menu is all there is, not Claude's.
  if (asked && !want && !(rec && rec.agent)) return res.json({ agent: asked.slice(0, 40), commands: [] });
  const agent = (rec && rec.agent) || want || 'claude';
  const map = rec && rec.agent === agent ? rec.map : null;
  let cwd = null;
  try { cwd = await backend.paneCwd(session, index); } catch (_) { /* unknown */ }
  res.json({ agent, commands: await agents.commandList(agent, map, cwd) });
});

// Connect a transcript to a window whose agent was started by hand (#144):
// candidates are that agent's sessions for the agent process's working
// directory (else the pane's), most recently written first. The phone shows
// them and the user picks one; nothing is attached without that.
const ATTACH_WINDOW_MS = 12 * 3600 * 1000;
async function attachCandidates(session, index, agent) {
  const a = agents.get(agent);
  if (!a || !a.discover) return { cwd: null, list: [] };
  const w = await chatWindow(session, index);
  const proc = agents.findAgentProcess(w.pid, agent, await agents.processRows());
  let cwd = proc ? await agents.processCwd(proc.pid) : null;
  if (!cwd) { try { cwd = await backend.paneCwd(session, index); } catch (_) { /* unknown */ } }
  if (!cwd) return { cwd: null, running: !!proc, list: [] };
  const list = a.discover({ cwd, since: Date.now() - ATTACH_WINDOW_MS }).slice(0, 5);
  // sure: the process says which is its own (linkRunning), so none is guessed.
  return { cwd, running: proc ? true : proc === null ? false : null, sure: !!(proc && a.asksProcess && a.asksProcess()), list, files: w.files };
}

// A hand-started agent (typed at the shell prompt) gets its transcript linked
// without a tap (#144): ?fresh=<ms> is how long the phone has seen the agent
// on screen (a duration, so phone and server clocks needn't agree). The
// newest session written since then, and not shown by another window, is
// this window's. Written to only once a prompt was sent, so that is when the
// chat view switches.
const AUTO_SLACK_MS = 3000;
function autoCandidate(r, fresh) {
  if (!Number.isFinite(fresh) || fresh < 0 || r.running === false || r.sure) return null;
  const since = Date.now() - Math.min(fresh, ATTACH_WINDOW_MS) - AUTO_SLACK_MS;
  // (Two agents in one folder write side by side.)
  const taken = agents.takenSessions(r.files);
  const hit = r.list.find((c) => c.mtime >= since && !taken.has(c.id));
  return hit ? hit.id : null;
}

app.get('/api/chat/:session/:index/candidates', async (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  const agent = String(req.query.agent || '');
  if (!agents.get(agent)) return res.status(400).json({ error: 'Unknown agent' });
  res.set('Cache-Control', 'no-store');
  const r = await attachCandidates(session, index, agent);
  const fresh = req.query.fresh === undefined ? NaN : parseInt(req.query.fresh, 10);
  res.json({
    agent, cwd: r.cwd, running: r.running,
    candidates: r.list.map((c) => ({ id: c.id, title: c.title, mtime: c.mtime })),
    auto: autoCandidate(r, fresh),
  });
});

app.post('/api/chat/:session/:index/attach', async (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  const body = req.body || {};
  const agent = String(body.agent || '');
  if (!agents.get(agent)) return res.status(400).json({ error: 'Unknown agent' });
  // Only a session the candidates route would offer: the id picks from that
  // list, so no path crosses the wire.
  const r = await attachCandidates(session, index, agent);
  const hit = r.list.find((c) => c.id === body.id);
  if (!hit) return res.status(404).json({ error: 'No such session for this window' });
  const w = await chatWindow(session, index);
  if (!agents.writeRecord(w.files, { agent, session_id: hit.id, transcript_path: hit.path, attached: true })) {
    return res.status(500).json({ error: 'Could not record the session' });
  }
  res.json({ ok: true });
});

// Why nothing meant for the terminal `uid` may be typed at this number, or null.
async function movedOn(uid, session, index) {
  if (typeof uid !== 'string' || !uid) return null;
  const now = await backend.uidAt(session, index);
  return now && now !== uid ? 'Another terminal has this number now, so nothing was sent.' : null;
}

// Why a message for `want` must not be typed into this window right now, or
// null when it may. In doubt it may not.
async function notReadyFor(want, session, index, uid) {
  const { agentLabel, screenReady } = await import('./public/viewers/ask-logic.js');
  const label = agentLabel(want);
  const facts = await backend.paneFacts(session, index);
  // uid: the window that was meant; its number may belong to a new one by now.
  if (!facts || (uid && facts.uid && facts.uid !== uid)) return 'This terminal has closed. Pick another agent.';
  const [st, screen] = await Promise.all([paneState(facts, { quiet: false }), screenState(session, index).catch(() => null)]);
  const shell = `${label} is not running in this terminal now. It is a shell, and a shell would run your message as a command.`;
  if (st.fg === 'shell') return shell;
  let agent = st.agent;
  // Without a process list (Windows, also with tmux in WSL) the name of the
  // program is not enough ("node"), so the screen has to say it.
  if (!agent && process.platform === 'win32') {
    const { files } = await chatWindow(session, index);
    agent = windowAgent(`${session}:${index}`, { files, pid: 0 }, screen, null);
    if (!agent) return shell;
  }
  if (agent !== want) return agent ? `${agentLabel(agent)} is running in this terminal, not ${label}.` : `${label} is not in front in this terminal: ${st.cmd || 'another program'} is.`;
  if (!screen) return `The screen of ${label} could not be read. Look at the terminal, then send again.`;
  const { prompt } = windowStatus.readScreen(want, screen.lines);
  if (prompt) return `${label} is waiting for an answer${prompt.question ? `: “${String(prompt.question).slice(0, 160)}”` : ''}. Answer it in the terminal first.`;
  const ready = screenReady(want, screen.lines.join('\n'));
  return ready.ok ? null : ready.why;
}

const signinCodes = new signinCode.SigninCode({
  facts: (session, index) => backend.paneFacts(session, index),
  capture: (session, index) => backend.capturePane(session, index, { scrollback: signinCode.BACK_ROWS }),
  cols: (session, index) => windowCols(backend, session, index),
  paste: (target, text, opts) => backend.paste(target, text, opts),
});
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
  // signinCode: from the sign-in card, the code its page (host) showed. Only for
  // a program that asks for one: lib/signin-code.js.
  if (req.body.signinCode) {
    signinCodes.send({ session, index, uid: req.body.uid, text, host: req.body.host, submit })
      .then(({ status, body }) => res.status(status).json(body), (err) => engineFailed(res, session, index, err.message));
    return;
  }
  // requireAgent: a message for that agent and nothing else. Typed into a shell
  // it would run as commands, so what is in the window is looked up now, not
  // taken from the last status pass.
  const want = req.body.requireAgent;
  if (want !== undefined && (typeof want !== 'string' || !(want === 'generic' || agents.get(want)))) return res.status(400).json({ error: 'Unknown agent' });
  const target = `${session}:${index}`;
  const check = want === undefined ? movedOn(req.body.uid, session, index)
    : notReadyFor(want, session, index, typeof req.body.uid === 'string' ? req.body.uid : null);
  check.then((why) => {
    if (why) return res.status(409).json({ error: why, code: want === undefined ? 'OTHER_WINDOW' : 'AGENT_NOT_READY' });
    return backend.paste(target, text, { submit }).then(() => res.json({ ok: true }));
  }).catch(
    (err) => engineFailed(res, session, index, err.message),
  );
});

// The sign-in that a program in this window gave to $BROWSER, or null. facts: the
// window's, from the engine. They name its pane, so nothing is asked again, and it
// is the pane they are about, also when tmux has given its number to another.
async function openedIn(session, index, facts) {
  if (!browserHook || session === ADMIN_SESSION) return null;
  const files = backend.localScrollback ? transcript.windowKeyFiles(session, index, null, backend.ns)
    : transcript.windowKeyFiles('', '', facts.paneId);
  return signinRecords.read(transcript.sessionsDir(), files, { server: facts.server, tty: facts.tty });
}
// ... for the page that has it open: its address, while it is waited for. Where
// that can be told (Linux): as long as the window's own program listens for it.
const openedSeen = new Map(); // window's uid -> { at, url, waits }
async function openedNow(session, index, facts) {
  const s = await openedIn(session, index, facts);
  if (!s) return null;
  if (!s.callback) return s.url;
  const seen = openedSeen.get(facts.uid);
  if (seen && seen.url === s.url && Date.now() - seen.at < 1000) return seen.waits ? s.url : null;
  const { host, port } = s.callback;
  const { who } = await listeners(facts.pid, host === 'localhost' ? ['127.0.0.1', '::1'] : [host], port);
  const waits = who === 'ours' || who === 'unknown';
  if (openedSeen.size > 200) openedSeen.clear();
  openedSeen.set(facts.uid, { at: Date.now(), url: s.url, waits });
  return waits ? s.url : null;
}

// The last step of a sign-in in this terminal: { url, uid, confirmPort? }, url
// being the 127.0.0.1 address a phone could not open. It holds a one-time code:
// neither it nor an error about it may be logged or sent back. What is allowed
// at all: lib/signin-relay.js.
const signinRelay = new SigninRelay({
  facts: (session, index) => backend.paneFacts(session, index),
  capture: (session, index) => backend.capturePane(session, index, { scrollback: BACK_ROWS }),
  cols: (session, index) => windowCols(backend, session, index),
  opened: openedIn,
  ownPort: (port) => port === PORT || (port >= TTYD_PORT_START && port <= TTYD_PORT_START + 30) || manager.taken.has(port), // 31 ports: ttyd-manager.js
});
app.post('/api/signin/callback/:session/:index', async (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  const { url, uid, confirmPort } = req.body || {};
  const { status, body } = await signinRelay.pass({ session, index, uid, text: url, confirmPort });
  res.status(status).json(body);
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
  const send = () => Promise.resolve(backend.sendChord(`${session}:${index}`, tokens)).then(() => res.json({ ok: true }));
  // Keys pressed one after another keep their order: only a caller that names
  // the terminal (an answer picked in the list) waits for the look.
  if (!req.body.uid) return send();
  movedOn(req.body.uid, session, index).then((why) => (why ? res.status(409).json({ error: why, code: 'OTHER_WINDOW' }) : send()))
    .catch((err) => engineFailed(res, session, index, err.message));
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
      // ?inject=0: just store it. The caller puts the path in its own message
      // ("Ask the agent" in a viewer) instead of having it typed at the prompt.
      if (req.query.inject === '0') {
        return res.json({ path: finalPath, name: path.basename(finalPath), originalName: req.file.originalname || null });
      }
      // Trailing space so the user can type more without a manual space first.
      backend.sendLiteral(target, finalPath + ' ', (sendErr) => {
        if (sendErr) {
          // File saved but the path couldn't be injected (e.g. the session/window
          // is gone). Keep the file (it's a valid upload), but log why.
          console.error(`Upload send-keys failed (${session}:${index}): ${sendErr.message.trim()}`);
          return engineFailed(res, session, index, sendErr.message);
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
app.get('/api/roots/:session/:index', (req, res, next) => {
  if (!FILEBROWSER_ENABLED) return res.status(503).json({ error: 'File browser disabled' });
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  windowCwd(session, index).then(async (cwd) => {
    if (!cwd) return res.status(404).json({ error: 'Working directory not found' });
    let roots;
    try {
      roots = await worktrees.buildRoots({
        cwd, session, index,
        sessions: SESSIONS,
        gitEnabled: FILEBROWSER_WORKTREES,
        denyConfig: fbDenyConfig,
      });
    } catch (_) {
      // Discovery is best-effort; fall back to the terminal root alone.
      roots = [{ path: cwd, kind: 'terminal', label: path.basename(cwd) || cwd, branch: null, owner: 'self', isDefault: true }];
    }
    // Another terminal's worktree goes by what the list calls that terminal.
    const open = adminAllows(req);
    roots = roots.map((r) => (r.owner && r.owner.session && (r.owner.session !== ADMIN_SESSION || open)
      ? { ...r, owner: { ...r.owner, name: nameOfWindow(r.owner) } } : r));
    res.set('Cache-Control', 'no-store');
    res.json({ roots });
  }).catch(next);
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

// The file a path in a message means (lib/file-refs.js): "src/a.ts:12",
// "exports/", "~/proj/b.kicad_pcb", "a.ts#L12-L30", "file:///abs/x.stl".
//
// GET  ?path=&from=&near=&own=  -> one, for a tap: { root, rel, name, path, line,
//      endLine, type, kind, viewer, html, mtime, size }, with `choices` when
//      several fit equally, { outside: true, path, ... } for a file that is in
//      none of this window's folders (the page then asks the person), or
//      { error }.
// POST { groups: [{ paths, from, near, own }] }, or { paths } alone -> which of
//      them exist, so that only those become links. An outside file is
//      { ok, outside } and nothing more.
//
// from: the folder the agent was in when it wrote the message; near: files and
// folders its tools touched in that turn (at most 16, the latest first). own:
// for a command's output, what the command itself names. For text without a
// message, such as the terminal's screen, all are read from the end of the
// agent's transcript; what a command printed can't be told from the rest there.
const refIndexes = new ProjectIndexes({ denyConfig: fbDenyConfig });
const grants = new Grants({ denyConfig: fbDenyConfig });
const rootsSeen = new Map(); // window and folder -> { at, roots }: a page asks many times in a row
async function windowRoots(session, index, cwd) {
  const key = `${session}:${index}\0${cwd}`;
  const had = rootsSeen.get(key);
  if (had && Date.now() - had.at < 1500) return had.roots;
  let roots;
  try {
    roots = (await worktrees.buildRoots({ cwd, session, index, sessions: SESSIONS, gitEnabled: FILEBROWSER_WORKTREES, denyConfig: fbDenyConfig }))
      .map((r) => ({ path: r.path, self: r.owner === 'self' }));
  } catch (_) { roots = []; }
  if (!roots.some((r) => r.path === cwd)) roots.unshift({ path: cwd, self: true });
  if (rootsSeen.size > 50) rootsSeen.clear();
  rootsSeen.set(key, { at: Date.now(), roots });
  return roots;
}
const turnSeen = new Map(); // window -> { at, from, near }
async function agentPlace(session, index) {
  const key = `${session}:${index}`;
  const had = turnSeen.get(key);
  if (had && Date.now() - had.at < 2000) return had;
  const out = { at: Date.now(), from: undefined, near: [] };
  try {
    const { rec } = await chatRecord(session, index);
    if (rec && rec.map) Object.assign(out, await agents.latestPlace(rec.agent, rec.map.path));
  } catch (_) { /* the terminal's own folder has to do */ }
  if (turnSeen.size > 50) turnSeen.clear();
  turnSeen.set(key, out);
  return out;
}
async function lookupFor(session, index, cwd, { from, near, own } = {}, opts = {}) {
  if (from === undefined && near === undefined) { ({ from, near } = await agentPlace(session, index)); own = near; }
  return new Lookup({ roots: await windowRoots(session, index, cwd), cwd, from, near, own, indexes: refIndexes, denyConfig: fbDenyConfig, ...opts });
}
// Every file route asks this first. When what runs the terminals is stuck it
// never answers, so there is an end to the waiting.
const CWD_WAIT_MS = 10000;
function windowCwd(session, index) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('The terminals do not answer'), { status: 504 })), CWD_WAIT_MS);
    paneCwd(session, index, (err, cwd) => { clearTimeout(timer); resolve(err ? null : cwd); });
  });
}
// The window a route names and the folder it is in, or an answer already sent.
async function refWindow(req, res) {
  const { session, index } = req.params;
  const no = (status, error) => { res.status(status).json({ error }); return null; };
  if (!FILEBROWSER_ENABLED) return no(503, 'File browser disabled');
  if (!validateSession(session)) return no(400, 'Invalid session');
  if (!validateIndex(index)) return no(400, 'Invalid index');
  res.set('Cache-Control', 'no-store');
  const cwd = await windowCwd(session, index);
  return cwd ? { session, index, cwd } : no(404, 'Working directory not found');
}
const failed = (req, res) => (err) => {
  if (res.headersSent) return res.destroy();
  if (!err.status) console.error(`${req.method} ${req.path}: ${err.stack || err}`);
  return res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong looking for this file' });
};

app.get('/api/resolve/:session/:index', (req, res) => {
  const raw = req.query.path != null ? String(req.query.path) : '';
  if (!raw || raw.length > 4096) return res.status(400).json({ error: 'Invalid path' });
  const list = (v) => (v === undefined ? undefined : [].concat(v).map(String));
  const near = list(req.query.near), own = list(req.query.own);
  const from = req.query.from === undefined ? undefined : String(req.query.from);
  refWindow(req, res).then(async (w) => {
    if (!w) return;
    const r = await (await lookupFor(w.session, w.index, w.cwd, { from, near, own })).find(raw);
    if (r.status) return res.status(r.status).json({ error: r.error });
    res.json(r);
  }).catch(failed(req, res));
});

app.post('/api/resolve/:session/:index', (req, res) => {
  const body = req.body || {};
  const groups = Array.isArray(body.groups) ? body.groups : [{ paths: body.paths, from: body.from, near: body.near, own: body.own }];
  const total = groups.reduce((n, g) => n + (g && Array.isArray(g.paths) ? g.paths.length : NaN), 0);
  if (!(total <= 200) || groups.length > 100 || (!body.groups && total > 100)) return res.status(400).json({ error: 'paths: 1-100 strings' });
  refWindow(req, res).then(async (w) => {
    if (!w) return;
    let pending = false;
    const all = [];
    for (const g of groups) {
      const look = await lookupFor(w.session, w.index, w.cwd, g, { waitIndex: false });
      const results = Object.create(null);
      for (const p of g.paths) {
        if (typeof p !== 'string' || !p || p.length > 4096 || p in results) continue;
        look.pending = false;
        const r = await look.find(p);
        if (r.status) results[p] = look.pending ? { ok: false, pending: true } : { ok: false };
        else if (r.outside) results[p] = { ok: true, outside: true };
        else results[p] = { ok: true, kind: r.kind, viewer: r.viewer, type: r.type, html: r.html, ...(g.about ? { root: r.root, rel: r.rel, path: r.path, mtime: r.mtime, size: r.size } : {}), ...(r.choices ? { choices: r.choices.length + r.more } : {}) };
        pending = pending || look.pending;
      }
      all.push(results);
      await new Promise((next) => setImmediate(next)); // the terminals come first
    }
    res.json(body.groups ? { groups: all } : { results: all[0] });
  }).catch(failed(req, res));
});

// The person saw the path of a file outside the project and said "Open": from
// now on, for a while, this window may read that one file. { path } is the real
// path GET answered with. -> { root, rel, ... } for the viewers, where root is
// the grant. The reasoning is at Grants in lib/file-refs.js.
app.post('/api/outside/:session/:index', (req, res) => {
  const p = req.body && typeof req.body.path === 'string' ? req.body.path : '';
  refWindow(req, res).then(async (w) => {
    if (!w) return;
    const root = grants.give(await grantWindow(w.session, w.index), p);
    const name = path.basename(p);
    const { kind, viewer } = filebrowser.classify(name);
    res.json({ root, rel: name, name, path: p, type: 'file', kind, viewer, html: /\.x?html?$/i.test(name), outside: true });
  }).catch(failed(req, res));
});
// A grant is for one window, and its number is used again after it is closed.
async function grantWindow(session, index) {
  const w = (await backend.listWindows([session])).find((x) => x.session === session && x.index === Number(index));
  if (!w) throw Object.assign(new Error('This terminal is closed'), { status: 404 });
  return `${session}:${index} ${w.uid || ''}`;
}
// withJail, for the two routes that read one file: they also take a grant.
function withFile(req, res, fn) {
  if (!isGrant(req.query.root)) return withJail(req, res, fn);
  refWindow(req, res).then(async (w) => {
    if (!w) return undefined;
    const abs = grants.open(await grantWindow(w.session, w.index), req.query.root, String(req.query.path || ''));
    return fn(abs, path.dirname(abs));
  }).catch(failed(req, res));
}

// HTML preview (#144): render a page from the machine (a UI being built) in
// the browser, with its relative CSS, scripts, images and data. Served under
// /preview/<token>/<path in its root>, where the token -- random, issued to
// the app by POST, kept in memory -- stands for one window root.
//
// The page is someone else's code running in this origin, so it is shut in:
// every response carries `Content-Security-Policy: sandbox` without
// allow-same-origin, which gives it an opaque origin -- no access to the
// app's storage, and its requests to the app's API carry `Origin: null`,
// which netguard rejects. Only GET/HEAD of /preview/<token>/ accept that
// origin (so its own module scripts and fetch() of sibling files work), and
// those need the token; Access-Control-Allow-Origin * lets the opaque origin
// read them. No Referer leaves with the token.
//
// It also gets no wider view of the machine than a page needs, and as little
// network to send it to as a browser can enforce: lib/preview.js.
const PREVIEW_TTL_MS = 12 * 3600 * 1000;
const PREVIEW_NETWORK = (process.env.UPTELIER_PREVIEW_NETWORK || '0') !== '0';
const HOME_REAL = (() => { try { return filebrowser.realpath(os.homedir()); } catch (_) { return os.homedir(); } })();
const previews = new Map(); // token -> { root (realpath), flat, pages, network, exp }
function previewToken(scope, page, network) {
  const now = Date.now();
  for (const [t, v] of previews) {
    if (v.exp < now) previews.delete(t);
    else if (!scope.only && !v.only && v.root === scope.root && v.flat === scope.flat && v.network === network) { v.exp = now + PREVIEW_TTL_MS; v.pages.add(page); return t; }
  }
  if (previews.size >= 64) previews.delete(previews.keys().next().value);
  const t = require('crypto').randomBytes(24).toString('base64url');
  previews.set(t, { ...scope, pages: new Set([page]), network, exp: now + PREVIEW_TTL_MS });
  return t;
}
const relUrl = (rel) => rel.split(path.sep).map(encodeURIComponent).join('/');

app.post('/api/preview/:session/:index', async (req, res) => {
  if (!FILEBROWSER_ENABLED) return res.status(503).json({ error: 'File browser disabled' });
  const { session, index } = req.params;
  if (!validateSession(session)) return res.status(400).json({ error: 'Invalid session' });
  if (!validateIndex(index)) return res.status(400).json({ error: 'Invalid index' });
  const raw = req.body && typeof req.body.path === 'string' ? req.body.path : '';
  const rootIn = req.body && typeof req.body.root === 'string' ? req.body.root : '';
  if (!raw || raw.length > 4096) return res.status(400).json({ error: 'Invalid path' });
  const cwd = await windowCwd(session, index);
  if (!cwd) return res.status(404).json({ error: 'Working directory not found' });
  // network: true lets this page load from and send to any address.
  const network = PREVIEW_NETWORK || req.body.network === true;
  let r, page, scope;
  if (isGrant(rootIn)) {
    // Outside the project only the page itself was allowed, nothing beside it.
    try { page = grants.open(await grantWindow(session, index), rootIn, raw); } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
    r = { name: raw, rel: raw, root: rootIn, type: 'file', html: /\.x?html?$/i.test(raw) };
    scope = { root: path.dirname(page), flat: true, only: true };
  } else {
    const roots = await windowRoots(session, index, cwd);
    // A path from the file browser is relative to its selected root.
    const from = roots.some((x) => x.path === rootIn) ? rootIn : undefined;
    r = await (await lookupFor(session, index, cwd, from ? { from, near: [] } : {})).find(raw);
    if (r.outside) r = { status: 404, error: 'Not found in this window\'s folders' };
    if (r.status) return res.status(r.status).json({ error: r.error });
  }
  if (r.type !== 'file' || !r.html) return res.status(400).json({ error: 'Not an HTML file' });
  if (!scope) {
    let realRoot;
    try { realRoot = filebrowser.realpath(r.root); page = filebrowser.resolveJailed(realRoot, r.rel); } catch (_) { return res.status(404).json({ error: 'File gone' }); }
    scope = preview.scopeFor(page, realRoot, HOME_REAL);
  }
  res.set('Cache-Control', 'no-store');
  res.json({ url: `/preview/${previewToken(scope, page, network)}/${relUrl(path.relative(scope.root, page))}`, name: r.name, rel: r.rel, root: r.root, network });
});

const PREVIEW_MAX = 50 * 1024 * 1024;
app.get(/^\/preview\/([A-Za-z0-9_-]{32})\/(.*)$/, async (req, res) => {
  const v = previews.get(req.params[0]);
  // No frame-ancestors here: the page's own frames have an opaque parent, which
  // it can't name. Framing one from elsewhere takes the token.
  res.set({
    'Content-Security-Policy': preview.csp(req.headers, v),
    'Access-Control-Allow-Origin': '*',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  const only = preview.connections(v);
  if (only) res.set('Connection-Allowlist', only);
  if (!v || v.exp < Date.now()) return res.status(404).type('text/plain').send('Preview expired: open it again from Uptelier.');
  if (preview.asOurScript(req.headers)) return res.status(403).end();
  const framed = preview.inFrame(req.headers, req.originalUrl, v);
  if (framed) return res.redirect(302, framed);
  const notFound = () => res.status(404).type('text/plain').send('Not found');
  let rel;
  try { rel = decodeURIComponent(req.params[1] || ''); } catch (_) { return res.status(400).end(); }
  let abs, st;
  try {
    abs = filebrowser.resolveJailed(v.root, rel);
    st = await fs.promises.stat(abs);
    if (st.isDirectory()) {
      if (!req.path.endsWith('/')) return res.redirect(302, req.path + '/');
      // Through the jail again: index.html may itself be a link.
      abs = filebrowser.resolveJailed(v.root, path.join(rel, 'index.html'));
      st = await fs.promises.stat(abs);
    }
  } catch (_) { return notFound(); }
  if (!st.isFile() || !preview.mayServe(v, abs)) return notFound();
  if (filebrowser.isDenied(abs, fbDenyConfig)) return res.status(403).type('text/plain').send('Access denied');
  let f;
  try { f = await openFile(abs); } catch (_) { return notFound(); }
  const { size } = f.st;
  if (size > PREVIEW_MAX) { f.fh.close().catch(() => {}); return res.status(413).end(); }
  res.type(path.extname(abs) || 'application/octet-stream');
  res.set('Content-Length', String(size));
  streamFile(res, f.fh, 0, req.method === 'HEAD' ? -1 : size - 1);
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
    try { realRoot = filebrowser.realpath(root); } catch (_) { return res.status(404).json({ error: 'Working directory not found' }); }
    const rel = path.relative(realRoot, abs);
    // parent === null means we're at the jail root — the UI offers no way up.
    const parent = rel === '' ? null : (path.dirname(rel) === '.' ? '' : path.dirname(rel));
    res.set('Cache-Control', 'no-store');
    res.json({ root: realRoot, path: rel, parent, truncated: result.truncated, entries: result.entries });
  });
});

// Size, mtime and kind of one file. For the viewers' live reload: an open viewer
// asks every couple of seconds and re-renders when the agent has rewritten the
// file. And for links from one document to another.
app.get('/api/files/:session/:index/stat', (req, res) => {
  withFile(req, res, (abs) => {
    let st;
    try { st = fs.statSync(abs); } catch (_) { return res.status(404).json({ error: 'Not found' }); }
    res.set('Cache-Control', 'no-store');
    const { kind, viewer } = filebrowser.classify(path.basename(abs));
    res.json({ size: st.size, mtime: st.mtimeMs, path: abs, file: st.isFile(), kind, viewer, html: /\.x?html?$/i.test(abs) });
  });
});

// The files under a folder that changed last (lib/recent-files.js). Paths are
// relative to the root, so they open like listed ones.
app.get('/api/files/:session/:index/recent', (req, res) => {
  withJail(req, res, async (abs, root) => {
    let r;
    try { r = await recentFiles(abs, { denyConfig: fbDenyConfig }); } catch (_) { return res.status(404).json({ error: 'Not found' }); }
    const base = path.relative(filebrowser.realpath(root), abs).split(path.sep).join('/');
    if (base) for (const e of r.entries) e.path = `${base}/${e.path}`;
    res.set('Cache-Control', 'no-store');
    res.json(r);
  });
});

// Files a viewer draws that their name doesn't tell from plain text; their
// beginning does.
const SNIFFED = {
  netlist: { ext: /\.json$/i, is: async (buf) => (await import('./public/viewers/netlist-parse.js')).looksLikeNetlist(buf.toString('utf8')) },
  log: { ext: /\.log$/i, is: async (buf) => { const m = await import('./public/viewers/log-parse.js'); return m.looksLikeToolLog(m.logText(buf)); } },
};
async function beginsAs(kind, fh, size) {
  const buf = Buffer.alloc(Math.min(size, 256 * 1024));
  const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
  return kind.is(buf.subarray(0, bytesRead));
}

// File browser: stream one file. Inline for images (lightbox), whatever a viewer
// module draws (as octet-stream) and text (code viewer, always text/plain so
// html/svg can't execute); everything else, and ?download=1, is
// sent as an attachment so the phone's Save/Open sheet appears.
app.get('/api/files/:session/:index/raw', (req, res) => {
  withFile(req, res, async (abs) => {
    let f;
    try { f = await openFile(abs); } catch (err) {
      return err.status || err.code === 'EISDIR' ? res.status(err.status || 400).json({ error: err.status ? err.message : 'Not a file' })
        : err.code === 'EACCES' || err.code === 'EPERM' ? res.status(403).json({ error: 'Permission denied' }) : res.status(404).json({ error: 'Not found' });
    }
    const { st } = f;
    // The file is open from here on: every way out must close it.
    const refuse = () => { f.fh.close().catch(() => {}); return res; };

    const name = path.basename(abs);
    const info = filebrowser.classify(name);
    // The text/hex viewer fetches bytes with ?view=1 and renders them itself
    // (textContent / hex dump — never injected as html/svg), so any file is safe
    // to hand it inline regardless of classify(). We still cap the size and keep
    // nosniff + octet-stream so the browser never executes the bytes.
    // ?as=netlist, ?as=log: a Yosys netlist is a .json like any other and a
    // Vivado log a .log, and both are often larger than the text cap. The same
    // inert bytes, up to the viewers' cap, but past the text cap only when the
    // beginning says that it is one.
    const as = Object.hasOwn(SNIFFED, String(req.query.as)) && SNIFFED[req.query.as].ext.test(name) ? SNIFFED[req.query.as] : null;
    const wantView = as || req.query.view === '1';
    const wantDownload = !wantView && (req.query.download === '1' || !info.inline);

    // Inline size caps — over the cap the client falls back to download.
    if (as) {
      if (st.size > FILEBROWSER_VIEW_MAX || (st.size > FILEBROWSER_INLINE_MAX && !(await beginsAs(as, f.fh, st.size)))) return refuse().status(413).json({ error: 'Too large to preview' });
    } else if (wantView) {
      if (st.size > FILEBROWSER_INLINE_MAX) return refuse().status(413).json({ error: 'Too large to preview' });
    } else if (!wantDownload) {
      const cap = info.kind === 'image' ? FILEBROWSER_IMAGE_MAX
        : info.kind === 'view' ? VIEWER_MAX[info.viewer] || FILEBROWSER_VIEW_MAX
        : FILEBROWSER_INLINE_MAX;
      if (st.size > cap) return refuse().status(413).json({ error: 'Too large to preview' });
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
    // Byte ranges: Safari refuses to play a <video> without them, and seeking
    // needs them everywhere.
    res.set('Accept-Ranges', 'bytes');
    let range;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      const start = m[1] ? +m[1] : Math.max(0, st.size - +m[2]);
      const end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
      if (start > end || start >= st.size) return refuse().status(416).set('Content-Range', `bytes */${st.size}`).end();
      range = { start, end };
      res.status(206).set('Content-Range', `bytes ${start}-${end}/${st.size}`);
    }
    res.set('Content-Length', String(range ? range.end - range.start + 1 : st.size));
    if (req.method === 'HEAD') return refuse().end();
    streamFile(res, f.fh, range ? range.start : 0, range ? range.end : st.size - 1);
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
  withJailRoot(req, res, async (root) => {
    let realRoot;
    try { realRoot = filebrowser.realpath(root); } catch (_) { return res.status(404).json({ error: 'Working directory not found' }); }
    let out;
    try {
      out = await gitreview.gitStatus(realRoot, {
        max: FILEBROWSER_LIST_MAX,
        // The deny-list decides which changed paths may be NAMED. `.git` is on
        // it, so the repository database is never listed even though git could
        // report it; a changed `.env` is dropped here, which also makes it
        // un-diffable below (the diff route applies the same check).
        isAllowed: (rel) => !filebrowser.isDenied(path.join(realRoot, rel), fbDenyConfig),
      });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not read git status' });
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
  withJailRoot(req, res, async (root, rel) => {
    // Lexical jail: a deleted or renamed-away file has no inode to realpath, so
    // resolveJailed can't be used. The value only ever becomes a `:(literal)`
    // pathspec for git, never an fs path — except in the untracked case below,
    // which does realpath-jail it.
    const bad = gitreview.checkRepoRelPath(rel);
    if (bad) return res.status(bad.status).json({ error: bad.error });
    let realRoot;
    try { realRoot = filebrowser.realpath(root); } catch (_) { return res.status(404).json({ error: 'Working directory not found' }); }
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
      out = await gitreview.gitFileDiff(realRoot, rel, {
        maxBytes: FILEBROWSER_DIFF_MAX,
        context: Number.isFinite(ctxRaw) ? ctxRaw : 3,
        oldPath,
        untracked,
      });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not diff this file' });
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
  // Only a ttyd this server started: another program on such a port would get
  // its pages served as the dashboard's own.
  if (!manager.taken.has(port)) return res.status(400).end('Invalid port');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  // Forward with full path intact — ttyd expects /term/PORT/...
  req.url = '/term' + req.url;
  proxy.web(req, res, { target: `http://127.0.0.1:${port}` });
});

// Errors as JSON, like every other answer, and never a stack trace: it names
// folders on this machine.
app.use((err, req, res, next) => {
  const status = err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error(`${req.method} ${req.path}: ${err.stack || err}`);
  if (res.headersSent) return next(err);
  // The parser quotes what it could not read, which may be a code or a password.
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'This is not valid JSON' });
  res.status(status).json({ error: status < 500 ? String(err.message || 'Bad request').slice(0, 200) : 'Something went wrong on the server' });
});

const server = http.createServer(app);

// Proxy WebSocket upgrades to ttyd. Upgrades bypass Express, so the
// Host/Origin guard must run here too — this socket is a live terminal.
server.on('upgrade', (req, socket, head) => {
  // Node hands the raw socket over with no 'error' listener and no Express
  // around it: a reset connection or a throw in here would end the process.
  socket.on('error', () => socket.destroy());
  handleUpgrade(req, socket, head).catch((err) => {
    console.warn(`Upgrade failed (${String(req.url).slice(0, 200)}): ${err.message}`);
    socket.destroy();
  });
});
async function handleUpgrade(req, socket, head) {
  if (!(await netguard.upgradeAllowed(req, socket, ALLOWED_HOSTS, REQUIRED_TS_USER)) || socket.destroyed) return;

  // First-party terminal path (UPTELIER_TERM=native): /ws/term/:session/:index.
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
      if (session === ADMIN_SESSION && !adminAllows(req)) {
        socket.end('HTTP/1.1 423 Locked\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const url = new URL(req.url, 'http://localhost');
      const cols = url.searchParams.get('cols');
      const rows = url.searchParams.get('rows');
      nativeWss.handleUpgrade(req, socket, head, (ws) => {
        nativeTerm.attach(ws, session, parseInt(index, 10), { cols, rows, ctl: url.searchParams.get('ctl') === '1', uid: url.searchParams.get('uid') || null });
      });
      return;
    }
    // Not the native route — fall through to the ttyd proxy below (e.g. the
    // /term/PORT/ws socket is still used by any ttyd page left open).
  }

  const match = req.url.match(/^\/term\/(\d+)(\/|$)/);
  if (!match) return socket.destroy();
  const port = parseInt(match[1], 10);
  if (!manager.taken.has(port)) return socket.destroy();
  // Forward with full path — ttyd expects /term/PORT/ws
  proxy.ws(req, socket, head, { target: `http://127.0.0.1:${port}` });
}

server.on('error', (err) => {
  console.error(`uptelier: ${err.message}`);
  if (!server.listening) process.exit(1); // port taken, bad address
});
server.listen(PORT, BIND_HOST, () => {
  // Every open terminal hangs off this process, so once it is up one bad
  // request or lost child must not take it down. Startup errors still do.
  process.on('uncaughtException', (err) => console.error('UNCAUGHT', (err && err.stack) || err));
  process.on('unhandledRejection', (err) => console.error('UNHANDLED', (err && err.stack) || err));
  console.log(`Uptelier running on http://localhost:${PORT}`);
  if (VERSION.commit) console.log(`Version: ${VERSION.commit.slice(0, 7)}${VERSION.branch ? ` (${VERSION.branch})` : ''}`);
  console.log(`Bind: ${BIND_HOST}${BIND_HOST === '0.0.0.0'
    ? ' — ALL interfaces, including your LAN; unset UPTELIER_HOST to restrict (see security.md)'
    : ''}`);
  if (!(process.env.UPTELIER_HOST || '').trim()) {
    console.log(`Only this computer can connect. For other devices: tailscale serve --bg http://localhost:${PORT}, or set UPTELIER_HOST (see README, Security)`);
  }
  if (ALLOWED_HOSTS.wildcard) {
    console.log('Host/Origin validation: DISABLED (UPTELIER_ALLOWED_HOSTS=*)');
  } else {
    console.log(`Host/Origin allowlist: ${[...ALLOWED_HOSTS.hosts].sort().join(', ')}`);
  }
  if (REQUIRED_TS_USER) {
    console.log(`Requiring Tailscale identity: ${REQUIRED_TS_USER}${BIND_HOST !== '127.0.0.1'
      ? ' — WARNING: only trustworthy when bound to 127.0.0.1 behind tailscale serve'
      : ''}`);
  }
  console.log(`Monitoring sessions: ${SESSIONS.join(', ')}`);
  // The first pass is a baseline: nothing already waiting is announced.
  statusTick();
  setInterval(statusTick, STATUS_POLL_MS).unref();
  console.log(`Terminal backend: ${TERM_BACKEND}${TERM_BACKEND === 'native' ? ' (first-party xterm.js + node-pty)' : ' (ttyd proxy)'}`);
  if (TERM_BACKEND === 'ttyd') console.log(`ttyd: ${TTYD_PATH}`);
  if (uploadsEnabled) {
    console.log(`Uploads: ${UPLOAD_DIR} (max ${UPLOAD_MAX_BYTES} bytes, retention ${UPLOAD_RETENTION_DAYS}d)`);
  } else {
    console.log('Uploads: disabled (UPLOAD_DIR not writable)');
  }
  if (FILEBROWSER_ENABLED) {
    console.log(`File browser: enabled (inline max ${FILEBROWSER_INLINE_MAX}B, image max ${FILEBROWSER_IMAGE_MAX}B, model max ${FILEBROWSER_MODEL_MAX}B, ecad max ${FILEBROWSER_ECAD_MAX}B, other viewers ${FILEBROWSER_VIEW_MAX}B)`);
    console.log(`Git review: ${FILEBROWSER_GIT ? `enabled (diff max ${FILEBROWSER_DIFF_MAX}B)` : 'disabled (set FILEBROWSER_GIT=1 to enable)'}`);
  } else {
    console.log('File browser: disabled (set FILEBROWSER_ENABLED=1 to enable)');
  }
  if (PUSH_ENABLED && !pushManager.getPublicKey()) {
    console.log('Push: not working (see above)');
  } else if (PUSH_ENABLED) {
    console.log(`Push: enabled (${pushManager.subscriptionCount()} subscription(s) loaded, poll ${PUSH_POLL_MS}ms)`);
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

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log('Shutting down, cleaning up ttyd processes...');
  // What is still held would be lost: the next start takes what it finds as
  // told. Not for long, an update waits for this.
  try {
    await Promise.race([notifier.tick(Date.now(), { all: true }), new Promise((r) => setTimeout(r, 2000))]);
  } catch (err) { console.warn(`Notify: ${err.message}`); }
  bellWatcher.stop();
  speech.stop();
  manager.killAll();
  nativeTerm.killAll();
  server.close();
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
