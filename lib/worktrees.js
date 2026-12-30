// Git worktree discovery + ownership attribution for the file browser.
//
// The file browser is rooted at a window's live pane_current_path (see
// filebrowser.js). This module lets a window ALSO browse the git worktrees of
// that repo — e.g. the throwaway worktree an agent is building in — by listing
// them and attributing each to the tmux window whose process subtree is cwd'd
// inside it ("this agent" vs another window's). Two invariants matter:
//   - Discovery is entirely server-side. The client only ever PICKS from the
//     set we return; withJail re-derives the same allowlist from the live pane
//     cwd and rejects any root not in it, so a client can never widen the jail.
//   - Attribution is best-effort (Linux /proc + tmux). Any failure degrades to
//     no owner rather than throwing, so plain worktree listing still works.

const fs = require('fs');
const path = require('path');
const { runGit } = require('./gitreview');
const filebrowser = require('./filebrowser');
const { getBackend } = require('./terminal-backend');

const backend = getBackend();

// Agents only hold a worktree as a process cwd during a tool run, so the live
// /proc signal is intermittent. Keep the last-seen owner for a window so the
// label sticks while the agent is idle between tools.
const OWNER_TTL_MS = 5 * 60 * 1000;
const ownerCache = new Map(); // worktree realpath -> { owner, ts }

// Tier 3: a Claude Code hook (PostToolUse on EnterWorktree/ExitWorktree) POSTs
// its tmux pane id + worktree cwd to /api/agent-cwd, giving an exact, instantly
// fresh owner the /proc poll can't. Kept longer than the /proc cache since it's
// an explicit signal, and cleared on ExitWorktree.
const HOOK_TTL_MS = 30 * 60 * 1000;
const hookCwd = new Map(); // tmux pane id (e.g. "%5") -> { cwd: realpath, ts }

function realpathOrNull(p) {
  try { return filebrowser.realpath(p); } catch (_) { return null; }
}

// Record (or, with a falsy cwd, clear) the worktree a pane's agent is in. cwd
// is realpath'd so it compares cleanly against worktree paths. now is injectable
// for tests.
function recordAgentCwd(paneId, cwd, now) {
  if (!paneId) return;
  if (cwd) {
    hookCwd.set(paneId, { cwd: realpathOrNull(cwd) || cwd, ts: now || Date.now() });
  } else {
    hookCwd.delete(paneId);
  }
}

// ---- git worktree discovery --------------------------------------------
// Parse `git worktree list --porcelain`. Records are separated by a blank
// line; the first record is the main worktree. Each record is a set of
// `key value` (or bare-key) lines: worktree <path>, HEAD <sha>, branch
// refs/heads/<name>, and optional flags detached / bare / locked / prunable.
function parseWorktreePorcelain(text) {
  const out = [];
  let cur = null;
  const flush = () => { if (cur) { out.push(cur); cur = null; } };
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line === '') { flush(); continue; }
    const sp = line.indexOf(' ');
    const key = sp === -1 ? line : line.slice(0, sp);
    const val = sp === -1 ? '' : line.slice(sp + 1);
    if (key === 'worktree') {
      flush();
      cur = { path: val, branch: null, isMain: out.length === 0, detached: false, bare: false, prunable: false };
    } else if (!cur) {
      continue;
    } else if (key === 'branch') {
      cur.branch = val.replace(/^refs\/heads\//, '');
    } else if (key === 'detached') {
      cur.detached = true;
    } else if (key === 'bare') {
      cur.bare = true;
    } else if (key === 'prunable') {
      cur.prunable = true;
    }
  }
  flush();
  return out;
}

// All worktrees of the repo containing `repoCwd`. [] if not a repo, git is
// missing, or the command otherwise fails — callers treat that as "no extra
// roots", never an error.
async function gitWorktrees(repoCwd) {
  try {
    const r = await runGit(repoCwd, ['worktree', 'list', '--porcelain']);
    return r.status === 0 ? parseWorktreePorcelain(r.stdout) : [];
  } catch (_) {
    return []; // git is taking too long
  }
}

// ---- root allowlist (security gate) ------------------------------------
// The set of absolute roots a window may browse: its live pane cwd plus the
// repo's git worktrees, as realpaths. Always recomputed from the live paneRoot
// so the client can never widen it. Denied dirs are excluded.
async function computeAllowlist(paneRoot, opts) {
  const options = opts || {};
  const denyConfig = options.denyConfig;
  const allow = [];
  const seen = new Set();
  const add = (p) => {
    const real = realpathOrNull(p);
    if (!real || seen.has(real)) return;
    if (denyConfig && filebrowser.isDenied(real, denyConfig)) return;
    seen.add(real);
    allow.push(real);
  };
  add(paneRoot);
  if (options.gitEnabled !== false) {
    for (const wt of await gitWorktrees(paneRoot)) {
      if (wt.bare || wt.prunable) continue;
      add(wt.path);
    }
  }
  return allow;
}

// Pure membership check: is `requestedRoot` (after realpath) one of `allowlist`?
function isAllowed(requestedRoot, allowlist) {
  const real = realpathOrNull(requestedRoot);
  if (!real) return false;
  return allowlist.includes(real);
}

async function isAllowedRoot(requestedRoot, paneRoot, opts) {
  return isAllowed(requestedRoot, await computeAllowlist(paneRoot, opts));
}

// ---- ownership attribution (Tier 2: /proc) -----------------------------
// /proc/<pid>/stat is "pid (comm) state ppid ..." and comm may contain spaces
// or parens, so split after the last ')'.
function buildPidChildren() {
  const children = new Map(); // ppid -> [pid]
  let entries;
  try { entries = fs.readdirSync('/proc'); } catch (_) { return children; }
  for (const ent of entries) {
    if (!/^\d+$/.test(ent)) continue;
    let stat;
    try { stat = fs.readFileSync('/proc/' + ent + '/stat', 'utf8'); } catch (_) { continue; }
    const rparen = stat.lastIndexOf(')');
    if (rparen === -1) continue;
    const fields = stat.slice(rparen + 2).split(' '); // [state, ppid, ...]
    const ppid = parseInt(fields[1], 10);
    if (!ppid) continue;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(parseInt(ent, 10));
  }
  return children;
}

function subtreePids(rootPids, children) {
  const out = [];
  const seen = new Set();
  const stack = rootPids.slice();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    const kids = children.get(pid);
    if (kids) for (const k of kids) stack.push(k);
  }
  return out;
}

// For each of our tmux windows: the pane ids it owns and the set of cwds across
// its whole process subtree (Linux /proc), plus the window's tracked launch dir
// where a live cwd is unavailable (native Windows — no /proc, #88). [] on any
// failure (tmux down) → attribution degrades to hook signals + cache only.
async function paneProcessOwners(sessions, deps = {}) {
  const be = deps.backend || backend;
  const panes = await be.listPanes();
  const sessionSet = sessions ? new Set(sessions) : null;
  const windows = new Map(); // session:index -> { session, index, name, paneIds, panePids, paneCwds }
  for (const { paneId, session, index, name, pid, cwd } of panes) {
    if (sessionSet && !sessionSet.has(session)) continue;
    const pidN = parseInt(pid, 10);
    // A pane is attributable through its pid (tmux + /proc subtree walk) or,
    // where the engine exposes no pid but reports a live cwd directly
    // (hearthd), through that cwd.
    if (!pidN && !cwd) continue;
    const key = session + ':' + index;
    let w = windows.get(key);
    if (!w) { w = { session, index, name, paneIds: [], panePids: [], paneCwds: [] }; windows.set(key, w); }
    if (paneId) w.paneIds.push(paneId);
    if (pidN) w.panePids.push(pidN);
    if (cwd) w.paneCwds.push(cwd);
  }
  if (!windows.size) return [];

  const children = buildPidChildren(); // empty where /proc is absent (Windows)
  const result = [];
  for (const w of windows.values()) {
    const cwds = new Set();
    for (const pid of subtreePids(w.panePids, children)) {
      const cwd = realpathOrNull('/proc/' + pid + '/cwd');
      if (cwd) cwds.add(cwd);
    }
    // No /proc (Windows): tmux can't report a live cwd, so attribute via the
    // window's tracked launch dir. Coarser than the subtree walk — it won't
    // follow an agent that cd's after launch — but tmux-windows can't surface
    // that to anyone anyway. Empty on Linux (nothing tracked there), so the
    // /proc signal above stays authoritative.
    const tracked = be.windowStartDir(w.session, w.index);
    if (tracked) cwds.add(realpathOrNull(tracked) || tracked);
    // Engine-reported pane cwds, for engines that report one per pane.
    for (const c of w.paneCwds) cwds.add(realpathOrNull(c) || c);
    result.push({ session: w.session, index: w.index, name: w.name, paneIds: w.paneIds, cwds });
  }
  return result;
}

// Containment check for "is this cwd inside that worktree". On Windows the
// two sides routinely disagree on separators (git prints worktree paths with
// '/', engines report cwds with '\', hooks send either — #107), so compare on
// a normalized form there. POSIX compares verbatim: '\' is a legal filename
// byte on Linux and must not be treated as a separator.
function cwdInside(cwd, wt) {
  if (process.platform === 'win32') {
    const c = String(cwd).replace(/\\/g, '/');
    const w = String(wt).replace(/\\/g, '/').replace(/\/+$/, '');
    return c === w || c.startsWith(w + '/');
  }
  return cwd === wt || cwd.startsWith(wt + path.sep);
}

// Pure owner resolution for one worktree, in priority order: an exact Tier 3
// hook signal, then a live /proc subtree match, then a recent cached owner.
// Returns { owner: {session,index,name}|null, source }. No I/O — the caller
// supplies the (already-gathered) hook entries, pane→window map, /proc owners,
// and cache so this stays unit-testable.
function resolveWorktreeOwner(wt, ctx) {
  const { hookEntries, paneToWindow, procOwners, cache, ts } = ctx;
  for (const e of hookEntries) {
    if (ts - e.ts > HOOK_TTL_MS) continue;
    if (cwdInside(e.cwd, wt)) {
      const win = paneToWindow.get(e.paneId);
      if (win) return { owner: win, source: 'hook' };
    }
  }
  for (const w of procOwners) {
    for (const cwd of w.cwds) {
      if (cwdInside(cwd, wt)) {
        return { owner: { session: w.session, index: w.index, name: w.name }, source: 'proc' };
      }
    }
  }
  const cached = cache.get(wt);
  if (cached && ts - cached.ts <= OWNER_TTL_MS) return { owner: cached.owner, source: 'cache' };
  return { owner: null, source: null };
}

// Map each worktree realpath to the window {session,index,name} that owns it.
// now is injectable for tests.
async function attributeOwners(worktreeRealpaths, sessions, now) {
  const ts = now || Date.now();
  const procOwners = await paneProcessOwners(sessions);
  const paneToWindow = new Map();
  for (const w of procOwners) {
    for (const paneId of w.paneIds) {
      paneToWindow.set(paneId, { session: w.session, index: w.index, name: w.name });
    }
  }
  // Snapshot live hook entries, pruning expired ones.
  const hookEntries = [];
  for (const [paneId, rec] of hookCwd) {
    if (ts - rec.ts > HOOK_TTL_MS) { hookCwd.delete(paneId); continue; }
    hookEntries.push({ paneId, cwd: rec.cwd, ts: rec.ts });
  }
  const ctx = { hookEntries, paneToWindow, procOwners, cache: ownerCache, ts };

  const map = new Map();
  for (const wt of worktreeRealpaths) {
    const { owner, source } = resolveWorktreeOwner(wt, ctx);
    // Only the intermittent /proc signal needs the last-seen cache. Hook
    // ownership already persists in hookCwd until an explicit ExitWorktree, so
    // caching it would mask that clear; 'cache' hits are already stored.
    if (owner && source === 'proc') ownerCache.set(wt, { owner, ts });
    else if (!owner) ownerCache.delete(wt);
    map.set(wt, owner);
  }
  return map;
}

// ---- root list for the UI ----------------------------------------------
// Build the selectable roots for the window (session:index) whose live cwd is
// `cwd`. Root 0 is always the terminal cwd (default). Worktrees follow, each
// tagged with owner: 'self' (this window), {session,index,name} (another
// window), or null (unclaimed); self-owned sort first.
async function buildRoots(opts) {
  const { cwd, session, index, sessions, gitEnabled, denyConfig } = opts;
  const termReal = realpathOrNull(cwd) || cwd;
  const terminal = {
    path: termReal, kind: 'terminal',
    label: path.basename(termReal) || termReal,
    branch: null, owner: 'self', isDefault: true,
  };
  if (gitEnabled === false) return [terminal];

  const seen = new Set([termReal]);
  const wtRoots = [];
  for (const wt of await gitWorktrees(cwd)) {
    if (wt.bare || wt.prunable) continue;
    const real = realpathOrNull(wt.path);
    if (!real) continue;
    if (seen.has(real)) {
      // The terminal cwd is itself a worktree — surface its branch on root 0.
      if (real === termReal && wt.branch) terminal.branch = wt.branch;
      continue;
    }
    if (denyConfig && filebrowser.isDenied(real, denyConfig)) continue;
    seen.add(real);
    wtRoots.push({ real, branch: wt.branch });
  }
  if (!wtRoots.length) return [terminal];

  const owners = await attributeOwners(wtRoots.map((w) => w.real), sessions);
  const built = wtRoots.map((w) => {
    const owner = owners.get(w.real) || null;
    let ownerTag = null;
    if (owner) {
      ownerTag = (owner.session === session && String(owner.index) === String(index))
        ? 'self' : owner;
    }
    return {
      path: w.real, kind: 'worktree',
      label: w.branch || path.basename(w.real) || w.real,
      branch: w.branch, owner: ownerTag, isDefault: false,
    };
  });
  const rank = (o) => (o === 'self' ? 0 : o ? 1 : 2);
  built.sort((a, b) => rank(a.owner) - rank(b.owner) || a.label.localeCompare(b.label));
  return [terminal].concat(built);
}

module.exports = {
  parseWorktreePorcelain,
  gitWorktrees,
  computeAllowlist,
  isAllowed,
  isAllowedRoot,
  recordAgentCwd,
  resolveWorktreeOwner,
  paneProcessOwners,
  attributeOwners,
  buildRoots,
  buildPidChildren,
  subtreePids,
};
