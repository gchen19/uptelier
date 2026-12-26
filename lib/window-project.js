'use strict';

// Which project a folder belongs to: its repository, the same one for all of
// its worktrees, or without one the folder itself. Read from the .git entries,
// since the window list asks for every window all the time and git would be a
// process each.

const fs = require('fs');
const path = require('path');
const { lostDrive } = require('./filebrowser');

const FRESH_MS = 30000;  // `git init` shows after so long
const KEEP = 500;
const WAIT_MS = 1000;    // nobody waits longer than this for one folder

const rules = (p, platform) => (platform === 'win32' || /^(?:[A-Za-z]:[\\/]|\\\\)/.test(p) ? path.win32 : path.posix);

// May the disk be asked about it? On Windows only behind a drive letter: a
// share would be connected to, and a distro started (filebrowser.networkShare).
const onDisk = (p, platform) => (platform === 'win32' ? /^[A-Za-z]:[\\/]/ : /^\//).test(p);

const nameOf = (dir, P) => P.basename(dir).replace(/(.)\.git$/, '$1') || dir; // "proj.git": a bare repository

function ownFolder(p, platform = process.platform) {
  const P = rules(p, platform);
  const key = P.normalize(p).replace(/(.)[\\/]+$/, (m, c) => (c === ':' ? `${c}${P.sep}` : c));
  return { key, name: nameOf(key, P), sub: '' };
}

// The folder of the main checkout behind a linked worktree's .git file; null
// for a file that stands for a repository of its own (a submodule).
async function mainOf(dir, P, io, platform) {
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(await io.readFile(P.join(dir, '.git'), 'utf8'));
  const gitDir = m && P.resolve(dir, m[1]);
  if (!gitDir || !onDisk(gitDir, platform)) return null;
  const rel = String(await io.readFile(P.join(gitDir, 'commondir'), 'utf8').catch(() => '')).trim();
  const common = rel && P.resolve(gitDir, rel);
  if (!common || !onDisk(common, platform)) return null;
  if (P.basename(common) === '.git') return P.dirname(common);
  // A submodule's is kept in the outer repository and says where its files are.
  const w = /^\s*worktree\s*=\s*"?(.+?)"?\s*$/m.exec(await io.readFile(P.join(common, 'config'), 'utf8').catch(() => ''));
  const files = w && P.resolve(common, w[1]);
  if (files && onDisk(files, platform)) return files;
  return P.basename(common).startsWith('.') ? P.dirname(common) : common; // proj/.bare, as some set it up
}

// -> { key, name, sub }. Never throws.
async function findProject(p, { platform = process.platform, io = fs.promises } = {}) {
  const own = ownFolder(p, platform);
  if (!onDisk(p, platform)) return own;
  const P = rules(p, platform);
  const real = async (dir) => {
    try { const r = await io.realpath(dir); return lostDrive(dir, r, platform) ? dir : r; } catch (_) { return dir; }
  };
  const project = async (dir, sub) => { const key = await real(dir); return { key, name: nameOf(key, P), sub }; };
  try {
    for (let dir = own.key, up; ; dir = up) {
      const st = await io.stat(P.join(dir, '.git')).catch(() => null);
      if (st && (st.isDirectory() || (st.isFile() && st.size < 8192))) {
        const main = st.isFile() ? await mainOf(dir, P, io, platform).catch(() => null) : null;
        if (main) return await project(main, P.basename(dir));
        return await project(dir, P.relative(dir, own.key).split(P.sep).join('/'));
      }
      up = P.dirname(dir);
      if (up === dir) break;
    }
    return await project(own.key, '');
  } catch (_) { return own; }
}

// The answers, kept: a list is served from here, at once.
class Projects {
  constructor({ find = findProject, freshMs = FRESH_MS, keep = KEEP, now = Date.now } = {}) {
    Object.assign(this, { find, freshMs, keep, now });
    this.map = new Map(); // folder -> { at, value, busy }
  }

  _entry(p) {
    let e = this.map.get(p);
    if (e && (e.busy || this.now() - e.at < this.freshMs)) return e;
    if (!e) {
      this.map.set(p, e = { at: 0, value: null, busy: null });
      if (this.map.size > this.keep) this.map.delete(this.map.keys().next().value);
    }
    e.at = this.now();
    e.busy = Promise.resolve().then(() => this.find(p)).then((v) => { e.value = v; }, () => {}).then(() => { e.busy = null; });
    return e;
  }

  // What is known now, else the folder itself until it is.
  of(p) { return p ? this._entry(p).value || ownFolder(p) : null; }

  // Wait a little for folders not seen before, so that a new window doesn't
  // appear in one group and move to another. Not again for a disk that hangs.
  async ready(folders, ms = 100) {
    const open = [...new Set(folders)].filter(Boolean).map((p) => this._entry(p))
      .filter((e) => !e.value && e.busy && this.now() - e.at < WAIT_MS).map((e) => e.busy);
    if (!open.length) return;
    let timer;
    await Promise.race([Promise.all(open), new Promise((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer);
  }
}

module.exports = { Projects, findProject, ownFolder };
