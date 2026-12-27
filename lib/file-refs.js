'use strict';

// From a path as someone wrote it to a file on this machine.
//
// An agent names files from where it is working, which is seldom where its
// terminal is: "exports/", "cad/plate.step", "plate.step". So a relative name
// is looked for in this order, and the first place that has it wins:
//
//   1. the folder the agent was in when it wrote that message
//   2. the folder the terminal is in now
//   3. the roots: the repository and its worktrees, the agent's own first
//   4. the folders of files it touched or listed in the same turn
//   5. anywhere in the project where a path ends like that
//
// Where several places fit equally well nothing is guessed: the answer lists
// them and the person picks. The same when one of the first three has it, but
// so does what the agent was just busy with: after an edit of hw/README.md,
// "I updated README.md" is not the README.md of the project's top. And what a
// command printed belongs to the folder the command ran in as much as to the
// agent's own (`cd docs && ls`), so there both are looked at.
//
// The rules of the file browser hold for all of it: what is shown lies in one
// of the window's roots after links are followed, and not on the deny list. A
// file elsewhere is only reported as "exists, outside" (see grants below).
// What the page sends along (the message's folder, the turn's folders) says
// where to look, never what may be seen.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const filebrowser = require('./filebrowser');

const WIN = process.platform === 'win32';
const MAX_REF = 4096;
const MAX_NEAR = 16;
const MAX_CHOICES = 12;

// "a.ts:12", "a.ts:12:4", "a.ts:12-30", "a.ts#L12-L30" -> path and lines.
function splitRef(raw) {
  let line = null, endLine = null;
  let m = /^(.*?)#L(\d{1,9})(?:-L?(\d{1,9}))?$/.exec(raw);
  if (!m) m = /^(.*?):(\d{1,9})(?:[-–](\d{1,9})|:\d{1,9})?$/.exec(raw);
  if (m && m[1]) { raw = m[1]; line = +m[2]; endLine = m[3] ? +m[3] : null; }
  if (endLine !== null && endLine < line) endLine = null;
  return { raw, line, endLine };
}

// file:// addresses. A host names the machine the file is on (`ls
// --hyperlink` writes it): another one's file is not here, and must not turn
// into \\host\share on Windows, which would log in there.
// -> a path, or null.
function fileUrlPath(url, { hostname = os.hostname(), win = WIN } = {}) {
  // "file://C:\a\b.stl", "file://C:/a/b.stl": not proper addresses, but what is
  // left when a program puts file:// before a Windows path. No host has a drive's
  // colon. Nothing is encoded in one with backslashes.
  if (win && /^file:\/\/\/?[a-z]:\\/i.test(url)) return url.includes('\0') ? null : url.replace(/^file:\/\/\/?/i, '');
  if (win) url = url.replace(/^(file:\/\/)(?=[a-z]:\/)/i, '$1/');
  const m = /^file:\/\/([^/\\]*)(\/[^\0]*)$/i.exec(url);
  if (!m) return null;
  const host = m[1].toLowerCase();
  const own = String(hostname).toLowerCase();
  if (host && host !== 'localhost' && host !== '127.0.0.1' && host !== own && host !== own.split('.')[0]) return null;
  let p;
  try { p = decodeURIComponent(m[2].replace(/\?.*$/, '')); } catch (_) { return null; }
  if (/^\/\//.test(p)) return null;
  return win ? p.replace(/^\/(?=[A-Za-z]:)/, '') : p;
}

const inside = (root, p) => {
  const rel = path.relative(root, p);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};

const fromHome = (p) => (p === '~' || /^~[\\/]/.test(p) ? path.join(os.homedir(), p.slice(1)) : p);

// Places that look like files and aren't: reading one can hang, or show the
// environment (and so the keys) of a running program.
const VIRTUAL = /^\/(?:proc|sys|dev|run\/secrets)(?:\/|$)/;

// On NTFS "name:stream" is the same file under a name no rule matches.
const hasStream = (p) => WIN && p.indexOf(':', 2) >= 0;

class Lookup {
  // roots: [{ path, self }] in the order of preference; self: the agent's own
  // worktree. cwd: where the terminal is. from: where the agent was. near:
  // files and folders of the turn, the latest first. own: for the output of a
  // command, the files and folders it names. indexes: ProjectIndexes.
  constructor({ roots, cwd, from, near, own, indexes, denyConfig, hostname, waitIndex = true }) {
    this.seen = new Map(); // path -> what is there, for this one request
    this.cwd = cwd;
    this.denyConfig = denyConfig;
    this.hostname = hostname;
    this.indexes = indexes || null;
    this.waitIndex = waitIndex;
    this.pending = false; // the project was still being read for one of them
    this.rootPaths = roots.map((r) => r.path);
    this.roots = [];
    for (const r of roots) {
      let real;
      try { real = filebrowser.realpath(r.path); } catch (_) { continue; }
      if (!this.roots.some((x) => x.real === real)) this.roots.push({ path: r.path, real, self: !!r.self });
    }
    const clean = (p) => typeof p === 'string' && p && p.length <= MAX_REF && !p.includes('\0');
    this.from = clean(from) && path.isAbsolute(from) && !this._network(from) ? from : null;
    const places = (list) => (Array.isArray(list) ? list : []).filter(clean).slice(0, MAX_NEAR).map(fromHome);
    this.near = places(near);
    const base = this.from || cwd;
    this.own = this._folders(places(own), base);
    this.home = this.roots.filter((r) => inside(r.real, this._real(base))).concat(
      this.roots.filter((r) => !inside(r.real, this._real(base)) && inside(r.real, this._real(cwd))));
  }

  _real(p) { const hit = this._at(p); return hit ? hit.real : p; }
  _network(p) { return filebrowser.needsNetwork(p, this.rootPaths); }

  // What is at this path: { real, dir } or null.
  _at(abs) {
    let hit = this.seen.get(abs);
    if (hit !== undefined) return hit;
    hit = null;
    if (!abs.includes('\0') && !hasStream(abs) && !this._network(abs) && !VIRTUAL.test(abs)) {
      try {
        const real = filebrowser.realpath(abs);
        const st = fs.statSync(real);
        if ((st.isFile() || st.isDirectory()) && !VIRTUAL.test(real)) hit = { real, dir: st.isDirectory(), mtime: st.mtimeMs, size: st.size };
      } catch (_) { /* not there, or not for us */ }
    }
    this.seen.set(abs, hit);
    return hit;
  }

  // Name `rel` in folder `base` -> hit or null. want: 'dir', 'file' or null.
  _in(base, rel, want) {
    // Seen before the path is made: resolve() turns "//host/x" on Windows
    // into a share, and drops what follows a drive.
    if (WIN && path.win32.isAbsolute(rel) && base !== '/') return null;
    const hit = this._at(path.resolve(base, rel));
    return hit && (!want || (want === 'dir') === hit.dir) ? hit : null;
  }

  // The folders among these places, and those of the files.
  _folders(places, base) {
    const out = [];
    for (const n of places) {
      const at = path.resolve(base, n);
      const hit = this._at(at);
      const dir = hit && hit.dir ? at : path.dirname(at);
      if (!out.includes(dir)) out.push(dir);
    }
    return out;
  }

  // How the page gets to it: a root it may browse and the path in there.
  _placed(hit, ref) {
    if (filebrowser.isDenied(hit.real, this.denyConfig)) {
      // Outside the project the answer is the one for a file that isn't there.
      return this.roots.some((r) => inside(r.real, hit.real)) ? { status: 403, error: 'Access denied' } : null;
    }
    const name = path.basename(hit.real);
    const about = { name, line: ref.line, endLine: ref.endLine, type: hit.dir ? 'dir' : 'file', mtime: hit.mtime, size: hit.size };
    const c = hit.dir ? { kind: 'dir' } : filebrowser.classify(name);
    about.kind = c.kind;
    about.viewer = c.viewer;
    about.html = !hit.dir && /\.x?html?$/i.test(name);
    for (const r of this.roots) {
      if (!inside(r.real, hit.real)) continue;
      const rel = path.relative(r.real, hit.real);
      try { if (filebrowser.resolveJailed(r.path, rel) !== hit.real) continue; } catch (_) { continue; }
      return { root: r.path, rel, path: hit.real, ...about };
    }
    // Outside, a folder is nothing: its contents are not for listing.
    if (hit.dir) return null;
    return { outside: true, path: hit.real, ...about };
  }

  // Several places at once: the one, a choice, or null.
  _pick(hits, ref) {
    const by = new Map();
    let denied = null;
    for (const h of hits) {
      if (by.has(h.real)) continue;
      const p = this._placed(h, ref);
      if (p && p.status) denied = p;
      else if (p) by.set(h.real, p);
    }
    const all = [...by.values()];
    if (!all.length) return denied;
    if (all.length === 1) return all[0];
    return { ...all[0], choices: all.slice(0, MAX_CHOICES), more: Math.max(0, all.length - MAX_CHOICES) };
  }

  // -> { root, rel, name, path, line, endLine, type, kind, viewer, html, mtime,
  //      size }, the same with `choices`, { outside: true, path, ... } or
  //    { status, error }
  async find(text) {
    const none = { status: 404, error: 'Not found in this window\'s folders' };
    if (typeof text !== 'string' || !text || text.length > MAX_REF || /[\0\r\n]/.test(text)) return none;
    let ref;
    if (/^file:/i.test(text)) {
      const at = /#L\d{1,9}(?:-L?\d{1,9})?$/.exec(text);
      ref = splitRef(at ? text.slice(0, at.index) + at[0] : text);
      ref.raw = fileUrlPath(ref.raw, { hostname: this.hostname });
      if (!ref.raw) return { status: 404, error: 'This address names a file on another machine' };
    } else ref = splitRef(text);
    // "exports/" is a folder, "exports:12" is not.
    const want = /[\\/]$/.test(ref.raw) ? 'dir' : ref.line !== null ? 'file' : null;
    return await this._find(ref, ref.raw, want)
      // A path written on Windows, read on another system.
      || (!WIN && ref.raw.includes('\\') && !/^[A-Za-z]:/.test(ref.raw) ? await this._find(ref, ref.raw.replace(/\\/g, '/'), want) : null)
      || none;
  }

  async _find(ref, raw, want) {
    // ".../cad/plate.step": shortened. Only its end is known, so nothing speaks
    // for the folder at hand.
    const cutOff = /^(?:\u2026|\.{3})[\\/]+/.exec(raw);
    if (cutOff) return this._inProject(ref, raw.slice(cutOff[0].length), want);
    raw = fromHome(raw);
    if (path.isAbsolute(raw)) {
      const hit = this._in('/', raw, want);
      const placed = hit && this._placed(hit, ref);
      if (placed) return placed;
      // "\e2e\x.kicad_pcb": the second half of a path that the agent wrapped
      // and whose first half scrolled away.
      const cut = raw.replace(/^[\\/]+/, '');
      if (!cut || /^[\\/]{2}/.test(raw) || /^[A-Za-z]:/.test(raw)) return null;
      return this._inRoots(ref, cut, want);
    }
    const own = this.own.map((d) => this._in(d, raw, want)).filter(Boolean);
    // 1 and 2
    for (const base of [this.from, this.cwd]) {
      const hit = base && this._in(base, raw, want);
      if (hit && this._placed(hit, ref)) return this._pick([...own, ...this._touched(raw, want), hit], ref);
      if (own.length && this._pick(own, ref)) return this._pick([...own, ...this._touched(raw, want)], ref);
    }
    const r = this._inRoots(ref, raw, want);
    if (r && !r.status && !r.choices) return this._pick([...this._touched(raw, want), this._at(r.path)], ref);
    return r || this._inTurn(ref, raw, want) || await this._inProject(ref, raw, want);
  }

  // The files of this turn that are called that. Not for "./a" and "../a":
  // who writes those says from where.
  _touched(raw, want) {
    if (want === 'dir' || /^\.{1,2}(?:[\\/]|$)/.test(raw)) return [];
    const base = this.from || this.cwd;
    const tail = path.sep + path.normalize(raw);
    return this.near.map((n) => path.resolve(base, n)).filter((p) => p.endsWith(tail)).map((p) => this._at(p)).filter((h) => h && !h.dir);
  }

  // 3. A root the agent or the terminal is in, then the agent's own worktree;
  // the other worktrees are all alike.
  _inRoots(ref, raw, want) {
    const first = /^[^\\/]+/.exec(raw);
    const look = (r) => {
      const hit = this._in(r.real, raw, want);
      if (hit) return inside(r.real, hit.real) ? hit : null;
      // Named from outside the project: "proj/cad/x.step", and proj is it.
      return first && first[0] === path.basename(r.real) ? this._in(path.dirname(r.real), raw, want) : null;
    };
    const rest = this.roots.filter((r) => !this.home.includes(r));
    for (const r of this.home.concat(rest.filter((x) => x.self))) {
      const hit = look(r);
      const placed = hit && this._placed(hit, ref);
      if (placed) return placed;
    }
    return this._pick(rest.filter((x) => !x.self).map(look).filter(Boolean), ref);
  }

  // 4
  _inTurn(ref, raw, want) {
    return this._pick(this._folders(this.near, this.from || this.cwd).map((d) => this._in(d, raw, want)).filter(Boolean), ref);
  }

  // 5. Only for a name that says enough: "exports/", "plate.step", but not a
  // bare word, which would open any folder of that name.
  async _inProject(ref, raw, want) {
    if (!this.indexes || !/[\\/]|\.[^.\s]+$/.test(raw)) return null;
    const parts = raw.split(WIN ? /[\\/]+/ : /\/+/).filter((p) => p && p !== '.');
    while (parts[0] === '..') parts.shift();
    if (!parts.length || parts.includes('..')) return null;
    const own = this.home.concat(this.roots.filter((r) => r.self && !this.home.includes(r)));
    // The outermost only: a folder inside another root is covered by that.
    const tops = own.filter((r) => !own.some((o) => o !== r && inside(o.real, r.real)));
    const asked = Date.now();
    for (const top of tops) {
      for (const after of [0, asked]) {
        if (!this.waitIndex && (after || !this.indexes.ready(top.real))) {
          // Read it anyway, for the next time this is asked.
          this.indexes.get(top.real, { after }).catch(() => {});
          this.pending = this.pending || !after;
          break;
        }
        const ix = await this.indexes.get(top.real, { after });
        if (!ix) break;
        const found = [];
        for (const f of ix.find(parts)) {
          const hit = this._in(top.real, f.rel, want) || this._respelled(top.real, f.rel, want);
          if (hit) found.push({ hit, noise: f.noise });
        }
        const good = found.filter((f) => !f.noise);
        const r = this._pick((good.length ? good : found).map((f) => f.hit), ref);
        if (r) return r;
      }
    }
    return null;
  }

  // The disk may spell an accent the other way (two characters for one).
  _respelled(root, rel, want) {
    if (/^[\x20-\x7e]*$/.test(rel)) return null;
    const dir = path.dirname(rel), name = path.basename(rel).normalize('NFC');
    let names;
    try { names = fs.readdirSync(path.join(root, dir)); } catch (_) { return null; }
    const real = names.find((n) => n.normalize('NFC') === name);
    return real ? this._in(path.join(root, dir), real, want) : null;
  }
}

// ---- files outside the project ---------------------------------------------
//
// Agents often write to /tmp or a scratch folder. Such a file can be opened
// after the person has seen its full path and said yes. That answer is a
// grant: a random token for exactly one real file, in one window, for a while.
//
// Who could abuse it, and why that gets them nothing:
//  - A hostile web page can't ask for one, or see whether a file exists:
//    lib/netguard.js refuses requests from other origins, and a page in the
//    HTML preview has an opaque origin and is refused the same way.
//  - An agent that was talked into it can print any path. The person sees
//    that path, not a label the agent chose, and what opens is shown to them
//    alone: nothing goes back to the agent, which could have read the file
//    itself. Logins and keys stay shut (deny list, checked on the real path).
//  - A name made to look like another (right-to-left marks, line breaks,
//    control characters) is spelled out by the page; and it is not linked in
//    the first place.
//  - A link that is swapped for another file after the question: the token is
//    for the real path, looked up again at every read, and stops working when
//    it leads elsewhere. The folder around the file never opens, so its
//    neighbours stay invisible.
//  - An administrator terminal's window needs its passphrase for every route
//    that names it, these too, and the server reads with its own rights, not
//    the administrator's.
const GRANT_IDLE_MS = 30 * 60 * 1000;
const GRANT_MAX_MS = 12 * 3600 * 1000;
const GRANT_PREFIX = 'grant:';
const MAX_GRANTS = 64;

class Grants {
  constructor({ denyConfig, now = Date.now } = {}) {
    this.denyConfig = denyConfig;
    this.now = now;
    this.byToken = new Map(); // token -> { win, real, born, exp }
  }

  // real: the path exactly as the person was shown it. -> 'grant:<token>', or
  // throws { status }.
  give(win, real) {
    const hit = this._check(real);
    const now = this.now();
    for (const [t, g] of this.byToken) {
      if (g.exp < now) this.byToken.delete(t);
      else if (g.win === win && g.real === hit) { this._extend(g, now); return GRANT_PREFIX + t; }
    }
    if (this.byToken.size >= MAX_GRANTS) this.byToken.delete(this.byToken.keys().next().value);
    const t = crypto.randomBytes(24).toString('base64url');
    const g = { win, real: hit, born: now, exp: 0 };
    this._extend(g, now);
    this.byToken.set(t, g);
    return GRANT_PREFIX + t;
  }

  _extend(g, now) { g.exp = Math.min(now + GRANT_IDLE_MS, g.born + GRANT_MAX_MS); }

  _check(p) {
    const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
    if (typeof p !== 'string' || !p || p.length > MAX_REF || p.includes('\0') || !path.isAbsolute(p)
      || hasStream(p) || filebrowser.needsNetwork(p, []) || VIRTUAL.test(p)) fail(400, 'Invalid path');
    let real, st;
    try { real = filebrowser.realpath(p); st = fs.statSync(real); } catch (_) { fail(404, 'Not found'); }
    if (real !== p) fail(409, 'This path leads to another file now');
    if (filebrowser.isDenied(real, this.denyConfig)) fail(403, 'Access denied');
    if (!st.isFile()) fail(400, 'Not a file');
    return real;
  }

  // The file behind a root the page sent, for this window. rel: what it asks
  // for in there, only ever the file itself. -> its real path, or throws.
  open(win, root, rel) {
    const g = this.byToken.get(String(root).slice(GRANT_PREFIX.length));
    const now = this.now();
    if (!g || g.win !== win || g.exp < now) throw Object.assign(new Error('Open this file again from its link'), { status: 403 });
    if (rel !== path.basename(g.real)) throw Object.assign(new Error('Not found'), { status: 404 });
    this._check(g.real);
    this._extend(g, now);
    return g.real;
  }
}
const isGrant = (root) => String(root || '').startsWith(GRANT_PREFIX);

module.exports = { Lookup, Grants, isGrant, splitRef, fileUrlPath, MAX_NEAR, GRANT_IDLE_MS, GRANT_MAX_MS };
