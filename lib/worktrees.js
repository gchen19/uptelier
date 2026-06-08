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
const { execFileSync } = require('child_process');
const filebrowser = require('./filebrowser');

// Agents only hold a worktree as a process cwd during a tool run, so the live
// /proc signal is intermittent. Keep the last-seen owner for a window so the
// label sticks while the agent is idle between tools.
const OWNER_TTL_MS = 5 * 60 * 1000;
const ownerCache = new Map(); // worktree realpath -> { owner, ts }

function realpathOrNull(p) {
  try { return fs.realpathSync(p); } catch (_) { return null; }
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
function gitWorktrees(repoCwd) {
  let out;
  try {
    out = execFileSync('git', ['-C', repoCwd, 'worktree', 'list', '--porcelain'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (_) {
    return [];
  }
  return parseWorktreePorcelain(out);
}

// ---- root allowlist (security gate) ------------------------------------
// The set of absolute roots a window may browse: its live pane cwd plus the
// repo's git worktrees, as realpaths. Always recomputed from the live paneRoot
// so the client can never widen it. Denied dirs are excluded.
function computeAllowlist(paneRoot, opts) {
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
    for (const wt of gitWorktrees(paneRoot)) {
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

function isAllowedRoot(requestedRoot, paneRoot, opts) {
  return isAllowed(requestedRoot, computeAllowlist(paneRoot, opts));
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

// For each of our tmux windows, the set of cwds across its whole process
// subtree. [] on any failure (non-Linux, tmux down) → attribution degrades.
function paneProcessOwners(sessions) {
  let raw;
  try {
    raw = execFileSync('tmux', ['list-panes', '-a', '-F',
      '#{session_name}|#{window_index}|#{window_name}|#{pane_pid}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (_) {
    return [];
  }
  const sessionSet = sessions ? new Set(sessions) : null;
  const windows = new Map(); // session:index -> { session, index, name, panePids }
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [session, index, name, pid] = line.split('|');
    if (sessionSet && !sessionSet.has(session)) continue;
    const pidN = parseInt(pid, 10);
    if (!pidN) continue;
    const key = session + ':' + index;
    let w = windows.get(key);
    if (!w) { w = { session, index, name, panePids: [] }; windows.set(key, w); }
    w.panePids.push(pidN);
  }
  if (!windows.size) return [];

  const children = buildPidChildren();
  const result = [];
  for (const w of windows.values()) {
    const cwds = new Set();
    for (const pid of subtreePids(w.panePids, children)) {
      const cwd = realpathOrNull('/proc/' + pid + '/cwd');
      if (cwd) cwds.add(cwd);
    }
    result.push({ session: w.session, index: w.index, name: w.name, cwds });
  }
  return result;
}

// Map each worktree realpath to the window {session,index,name} whose subtree
// is cwd'd inside it, falling back to a fresh cached owner. now is injectable
// for tests.
function attributeOwners(worktreeRealpaths, sessions, now) {
  const ts = now || Date.now();
  const owners = paneProcessOwners(sessions);
  const map = new Map();
  for (const wt of worktreeRealpaths) {
    let found = null;
    for (const w of owners) {
      for (const cwd of w.cwds) {
        if (cwd === wt || cwd.startsWith(wt + path.sep)) {
          found = { session: w.session, index: w.index, name: w.name };
          break;
        }
      }
      if (found) break;
    }
    if (found) {
      ownerCache.set(wt, { owner: found, ts });
      map.set(wt, found);
    } else {
      const cached = ownerCache.get(wt);
      if (cached && ts - cached.ts <= OWNER_TTL_MS) {
        map.set(wt, cached.owner);
      } else {
        if (cached) ownerCache.delete(wt);
        map.set(wt, null);
      }
    }
  }
  return map;
}

// ---- root list for the UI ----------------------------------------------
// Build the selectable roots for the window (session:index) whose live cwd is
// `cwd`. Root 0 is always the terminal cwd (default). Worktrees follow, each
// tagged with owner: 'self' (this window), {session,index,name} (another
// window), or null (unclaimed); self-owned sort first.
function buildRoots(opts) {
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
  for (const wt of gitWorktrees(cwd)) {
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

  const owners = attributeOwners(wtRoots.map((w) => w.real), sessions);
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
  attributeOwners,
  buildRoots,
};
