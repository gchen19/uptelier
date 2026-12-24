'use strict';

// "Recently changed" in the file browser: the files under a folder, newest
// first. After telling an agent to change a part, the file it just wrote is the
// one the user wants, wherever in the project it is.
//
// A walk over the tree, because no index exists that also knows ignored files
// (exports and renders usually are). It is bounded in folders, files and time,
// and goes level by level, so a big tree still answers with what is near the
// top; `truncated` says that something was left out.

const fs = require('fs');
const path = require('path');
const { classify, isDenied, realpath } = require('./filebrowser');

// Caches and installed packages: never what someone just made.
const SKIP_DIRS = new Set(['node_modules', 'bower_components', 'site-packages', '__pycache__', 'venv', 'fp-info-cache', 'simplecov', '$recycle.bin']);
// Folders tools write into. Usually noise, but exports and fabrication files
// land there too: looked through last, and only for files with a viewer.
const BUILD_DIRS = new Set(['build', 'dist', 'out', 'target', 'obj', 'coverage', 'vendor']);
const SKIP_FILES = /^(\.ds_store|thumbs\.db|desktop\.ini|fp-info-cache|\.#.*|~\$.*|#.*#)$|(~|\.(swp|swo|swn|tmp|part|crdownload|pyc|pyo|o|lock|lck))$/i;

const inFlight = new Map(); // folder -> the walk under way

function recentFiles(absRoot, opts = {}) {
  // Several taps, or several phones: one walk.
  const key = `${absRoot}\0${opts.max || ''}`;
  if (!inFlight.has(key)) inFlight.set(key, walk(absRoot, opts).finally(() => inFlight.delete(key)));
  return inFlight.get(key);
}

// absRoot: a folder that already passed the jail. Links are not followed, so
// nothing outside it can turn up. -> { entries: [{ path, name, size, mtime,
// kind, viewer? }], truncated }; path is relative to absRoot, with "/".
async function walk(absRoot, { denyConfig, max = 40, maxDirs = 5000, maxFiles = 60000, timeMs = 2500 } = {}) {
  const root = realpath(absRoot);
  const until = Date.now() + timeMs;
  const main = [{ abs: root, rel: '', build: false }];
  const later = [];
  const found = [];
  let dirs = 0, files = 0, truncated = false;

  async function look(d) {
    let list;
    try { list = await fs.promises.readdir(d.abs, { withFileTypes: true }); } catch (_) { return; } // gone or not allowed
    const mine = [];
    for (const e of list) {
      const name = e.name;
      const low = name.toLowerCase();
      if (e.isDirectory()) {
        if (low.startsWith('.') || SKIP_DIRS.has(low) || low.endsWith('-backups')) continue;
        const abs = path.join(d.abs, name);
        if (isDenied(abs, denyConfig)) continue;
        const build = d.build || BUILD_DIRS.has(low);
        (build ? later : main).push({ abs, rel: d.rel + name + '/', build });
      } else if (e.isFile() && !SKIP_FILES.test(name)) {
        const c = classify(name);
        if (d.build && c.kind !== 'view' && c.kind !== 'image') continue;
        const abs = path.join(d.abs, name);
        if (!isDenied(abs, denyConfig)) mine.push({ abs, rel: d.rel + name, name, c });
      }
    }
    for (let i = 0; i < mine.length; i += 32) {
      if (files >= maxFiles || Date.now() > until) { truncated = true; break; }
      const part = mine.slice(i, i + 32);
      files += part.length;
      await Promise.all(part.map(async (f) => {
        let st;
        try { st = await fs.promises.lstat(f.abs); } catch (_) { return; }
        if (!st.isFile()) return;
        found.push({ path: f.rel, name: f.name, size: st.size, mtime: st.mtimeMs, kind: f.c.kind, ...(f.c.viewer ? { viewer: f.c.viewer } : {}) });
      }));
    }
    if (found.length > max * 50) trim();
  }
  function trim() {
    found.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
    if (found.length > max) found.length = max;
  }

  while (main.length || later.length) {
    if (dirs >= maxDirs || files >= maxFiles || Date.now() > until) { truncated = true; break; }
    const batch = (main.length ? main : later).splice(0, 8);
    dirs += batch.length;
    await Promise.all(batch.map(look));
  }
  trim();
  return { entries: found, truncated };
}

module.exports = { recentFiles };
