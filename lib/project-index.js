'use strict';

// The names of a project's files and folders, to find "exports/bracket.stl"
// when all that is known is how a path ends. An agent that works in hw/cad
// says it that way, and the terminal's own folder is somewhere else.
//
// Two sources, because neither is enough: `git ls-files` knows every tracked
// file, also in a repository too big to walk; a walk knows what git doesn't
// (exports that are ignored, repositories inside the repository, folders
// without git). Both are bounded, so a huge tree costs a second or two of
// waiting on the disk, once, and never more memory than MAX_ENTRIES names.
//
// It only ever proposes. The caller looks at the disk before it says that a
// file is there.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const gitSafe = require('./git-safe');
const { isDenied, realpath } = require('./filebrowser');

const MAX_ENTRIES = 300000;
const MAX_WALK_DIRS = 12000;
const WALK_MS = 2500;
const GIT_MS = 6000;
const MIN_AGE_MS = 3000;       // a miss looks again, but not more often than this
const KEEP_MS = 10 * 60 * 1000;
const MAX_INDEXES = 4;

// Never what someone just made: not looked into at all.
const SKIP_DIRS = new Set(['node_modules', 'bower_components', 'site-packages', '__pycache__', 'venv', '$recycle.bin']);
// Other people's files, and copies: when the same name is also somewhere else,
// that one is meant. Folders that start with a "." are the same.
const NOISE_DIRS = new Set(['coverage', 'vendor', 'third_party']);
// Where tools write. An export may well be what was meant, so these count as
// any other, only further down in a list. They are read last.
const OUTPUT_DIRS = new Set(['build', 'dist', 'out', 'target', 'obj', 'tmp', 'temp']);

// Names are compared as people type them: accents in either form, and without
// regard to case where the disk has none.
const FOLD = process.platform === 'win32' || process.platform === 'darwin';
const fold = (s) => { const n = s.normalize('NFC'); return FOLD ? n.toLowerCase() : n; };

class ProjectIndex {
  constructor(root) {
    this.root = root;
    this.dirs = [''];                 // folder id -> path in the project, with "/" at its end
    this.dirIds = new Map([['', 0]]);
    this.byName = new Map();          // name -> folder id, or a list of them
    this.count = 0;
    this.full = false;                // stopped at MAX_ENTRIES
  }

  dirId(rel) {
    let id = this.dirIds.get(rel);
    if (id !== undefined) return id;
    id = this.dirs.length;
    this.dirs.push(rel);
    this.dirIds.set(rel, id);
    const cut = rel.lastIndexOf('/', rel.length - 2) + 1;
    this.add(this.dirId(rel.slice(0, cut)), rel.slice(cut, -1)); // the folder itself has a name too
    return id;
  }

  // The caller adds a file once per source; double entries are sorted out in
  // find(), which is cheaper than remembering 300000 pairs.
  add(dir, name) {
    if (this.count >= MAX_ENTRIES) { this.full = true; return; }
    this.count++;
    const key = fold(name);
    const had = this.byName.get(key);
    if (had === undefined) this.byName.set(key, dir);
    else if (typeof had === 'number') { if (had !== dir) this.byName.set(key, [had, dir]); } else had.push(dir);
  }

  addFile(rel) {
    const cut = rel.lastIndexOf('/') + 1;
    this.add(this.dirId(rel.slice(0, cut)), rel.slice(cut));
  }

  // Paths in the project (with "/") that end in `parts`, the likely ones
  // first: [{ rel, noise, output }]. The last part's own spelling is the one asked
  // for; the disk settles it.
  find(parts, limit = 200) {
    const had = this.byName.get(fold(parts[parts.length - 1]));
    if (had === undefined) return [];
    const before = parts.length > 1 ? `/${parts.slice(0, -1).map(fold).join('/')}/` : '/';
    const out = new Map();
    for (const id of typeof had === 'number' ? [had] : had) {
      const dir = this.dirs[id];
      if (!`/${fold(dir)}`.endsWith(before)) continue;
      const rel = dir + parts[parts.length - 1];
      if (!out.has(rel)) out.set(rel, { rel, noise: isNoise(dir), output: isOutput(dir) });
      if (out.size >= limit) break;
    }
    return [...out.values()].sort((a, b) => a.noise - b.noise || a.output - b.output || a.rel.length - b.rel.length || (a.rel < b.rel ? -1 : 1));
  }
}
const isNoise = (dir) => dir.split('/').some((s) => s.startsWith('.') || NOISE_DIRS.has(s.toLowerCase()));
const isOutput = (dir) => dir.split('/').some((s) => OUTPUT_DIRS.has(s.toLowerCase()));

// Everything git tracks, as it comes in, so that a long list never holds up
// the terminals this process also carries.
async function gitFiles(root, onFile) {
  const { argv, env } = await gitSafe.command(root, ['ls-files', '-z', '--cached']);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', argv, { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch (_) { resolve(); return; }
    const timer = setTimeout(() => child.kill('SIGKILL'), GIT_MS);
    let rest = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      const list = (rest + d).split('\0');
      rest = list.pop();
      for (const f of list) if (onFile(f) === false) { child.kill('SIGKILL'); return; }
    });
    const end = () => { clearTimeout(timer); resolve(); };
    child.on('error', end);
    child.on('close', end);
  });
}

// Level by level, so that a tree too big to finish has its top complete.
// Links are not followed.
async function walk(root, denyConfig, onEntry) {
  const until = Date.now() + WALK_MS;
  const main = [''];
  const later = [];
  let seen = 0;
  while (main.length || later.length) {
    if (seen >= MAX_WALK_DIRS || Date.now() > until) return false;
    const batch = (main.length ? main : later).splice(0, 16);
    seen += batch.length;
    const lists = await Promise.all(batch.map((rel) => fs.promises.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => [])));
    for (let i = 0; i < batch.length; i++) {
      for (const e of lists[i]) {
        const low = e.name.toLowerCase();
        const rel = batch[i] + e.name;
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(low) || low === '.git' || isDenied(path.join(root, rel), denyConfig)) continue;
          onEntry(rel + '/', true);
          (low.startsWith('.') || NOISE_DIRS.has(low) || OUTPUT_DIRS.has(low) ? later : main).push(rel + '/');
        } else if (onEntry(rel, false) === false) return false;
      }
    }
  }
  return true;
}

async function build(root, denyConfig) {
  const ix = new ProjectIndex(root);
  const tracked = new Set(); // folders whose tracked files are in already
  const known = new Set();
  await gitFiles(root, (rel) => {
    if (!rel || /(?:^|\/)node_modules\//.test(rel)) return true;
    ix.addFile(rel);
    tracked.add(rel.slice(0, rel.lastIndexOf('/') + 1));
    known.add(rel);
    return !ix.full;
  });
  if (!ix.full) {
    await walk(root, denyConfig, (rel, dir) => {
      if (dir) { ix.dirId(rel); return true; }
      if (!tracked.has(rel.slice(0, rel.lastIndexOf('/') + 1)) || !known.has(rel)) ix.addFile(rel);
      return !ix.full;
    });
  }
  return ix;
}

// A home folder or a whole disk is no project: walking it would take in
// everything the person has (and macOS would ask for each protected folder).
function isProject(root, home = os.homedir()) {
  const inside = (d, p) => { const r = path.relative(d, p); return !r.startsWith('..') && !path.isAbsolute(r); };
  if (path.dirname(root) === root) return false;
  if (inside(root, home)) return false;
  try { return !inside(root, realpath(home)); } catch (_) { return true; }
}

class ProjectIndexes {
  constructor({ denyConfig, home } = {}) {
    this.denyConfig = denyConfig;
    this.home = home;
    this.byRoot = new Map(); // root -> { ix, at, took, busy, used }
  }

  // -> the index of `root`, or null when it is no project. after: only one
  // begun later than this will do (something was not found in the last one).
  // A new one is not started more often than ten times its own duration
  // allows, so a big project isn't read over and over for a name that simply
  // doesn't exist.
  async get(root, { after = 0 } = {}) {
    if (!isProject(root, this.home)) return null;
    const now = Date.now();
    for (const [k, v] of this.byRoot) if (!v.busy && now - v.used > KEEP_MS) this.byRoot.delete(k);
    let e = this.byRoot.get(root);
    if (!e) {
      this.byRoot.set(root, e = { ix: null, at: 0, took: 0, busy: null, used: now });
      if (this.byRoot.size > MAX_INDEXES) {
        const old = [...this.byRoot].filter(([k, v]) => k !== root && !v.busy).sort((a, b) => a[1].used - b[1].used)[0];
        if (old) this.byRoot.delete(old[0]);
      }
    }
    e.used = now;
    const stale = !e.ix || (e.at < after && now - e.at > Math.max(MIN_AGE_MS, e.took * 10));
    if (stale && !e.busy) {
      e.busy = build(root, this.denyConfig).then((ix) => { e.ix = ix; e.at = now; e.took = Date.now() - now; }, () => {})
        .finally(() => { e.busy = null; });
    }
    if (e.busy) await e.busy;
    return e.ix;
  }

  // Is there an answer without waiting?
  ready(root) { const e = this.byRoot.get(root); return !!(e && e.ix); }
}

module.exports = { ProjectIndex, ProjectIndexes, isProject, MIN_AGE_MS };
