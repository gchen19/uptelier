'use strict';

// Whose records are these? The files kept per window (which agent and
// transcript, its title, its last hook event) are named after the engine's own
// window id, and those ids start over: a tmux server begins again at %0 after
// a reboot, hearthd reuses an index. So when a window is seen for the first
// time, whatever was written before it can have existed belongs to an earlier
// one and is removed.
//
//   adopt(panes, filesFor)   call before reading records; cheap once seen
//   prune(panes, filesFor)   long-dead windows' files, now and then
//
// panes: the engine's listPanes(). filesFor(pane): that window's file names.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const KEEP_MS = 30 * 24 * 3600 * 1000;

class WindowRecords {
  // dirs(): the folders holding such files. sessions: those this server shows.
  constructor({ backend, dirs, sessions }) {
    this.backend = backend;
    this.dirs = dirs;
    this.sessions = sessions;
    this.seen = new Set();
  }

  async adopt(panes, filesFor) {
    const id = (p) => `${p.paneId}:${p.pid}`;
    const fresh = panes.filter((p) => !this.seen.has(id(p)));
    if (fresh.length) {
      const bornAt = await this._births();
      for (const p of fresh) {
        const born = bornAt(p);
        if (born) this._dropOlder(filesFor(p), born);
        this.seen.add(id(p));
      }
    }
    if (this.seen.size > panes.length + 200) {
      const live = new Set(panes.map(id));
      for (const k of this.seen) if (!live.has(k)) this.seen.delete(k);
    }
  }

  // -> (pane) => the earliest moment a record of it can have been written, or
  // 0 when the engine doesn't say.
  async _births() {
    const be = this.backend;
    if (be.localScrollback) {
      const known = [be, be.admin && be.admin.backend].flatMap((b) => (b && b.snapshot && b.snapshot.windows) || []);
      const created = new Map(known.map((w) => [w.target, w.created]));
      return (p) => (created.get(p.paneId) || 0) - 100; // file times lag the clock a little
    }
    const started = await this._tmuxStarted();
    return () => started;
  }

  // Not per pane: tmux never reuses a pane id while its server runs.
  _tmuxStarted() {
    return new Promise((resolve) => {
      try {
        execFile(this.backend.bin, this.backend._argv(['display-message', '-p', '#{start_time}']),
          { encoding: 'utf8', timeout: 5000, windowsHide: true }, (err, out) => {
            const s = /^\d{9,11}$/.test(String(out || '').trim()) ? Number(out) : 0;
            // In a WSL distro another clock runs than the one that dates the files.
            resolve(err || !s ? 0 : s * 1000 - (process.platform === 'win32' ? 5000 : 0));
          });
      } catch (_) { resolve(0); }
    });
  }

  // Without a pause between the look and the removal: the window's own record
  // may be written at this very moment. A few small local files, once a window.
  _dropOlder(files, born) {
    for (const d of this.dirs()) {
      for (const f of files) {
        const full = path.join(d, f);
        try { if (fs.statSync(full).mtimeMs < born) fs.unlinkSync(full); } catch (_) { /* none */ }
      }
    }
  }

  // Only names this engine and these sessions use: another server (another
  // engine, a test instance) may share the folder and still show its windows.
  _ours(file) {
    if (!this.backend.localScrollback) return /^tmux_\d+\.json$/.test(file);
    const m = /^hearthd~([^~]+)~(.+)~\d+\.json$/.exec(file);
    return !!m && m[1] === (this.backend.ns || 'default') && this.sessions.includes(m[2]);
  }

  async prune(panes, filesFor, now = Date.now()) {
    if (!panes.length) return; // no answer from the engine looks the same
    const live = new Set(panes.flatMap(filesFor));
    for (const d of this.dirs()) {
      let names;
      try { names = await fs.promises.readdir(d); } catch (_) { continue; }
      for (const f of names) {
        if (live.has(f) || !this._ours(f)) continue;
        const full = path.join(d, f);
        try { if ((await fs.promises.stat(full)).mtimeMs < now - KEEP_MS) await fs.promises.unlink(full); } catch (_) { /* gone */ }
      }
    }
  }
}

module.exports = { WindowRecords, KEEP_MS };
