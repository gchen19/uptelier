'use strict';

// The last step of a sign-in, passed on from a phone (#198).
//
// `aws login` and others listen on http://127.0.0.1:<port> for the browser to
// come back to. A phone's browser can't: there 127.0.0.1 is the phone. Its
// address, with the code in it, is pasted into Hearthbay, and requested here
// once, on the computer.
//
// A server that requests addresses it is handed is a hole by itself, so:
//   - The paste decides nothing. The window's own text is read here, and host,
//     port and path come from the redirect_uri printed there. The paste must
//     name the same, and the same `state`. That one is compared before anything
//     is sent also because some programs give up at a wrong one (aws 2.36).
//   - Whatever listens there must belong to the window (Linux, by /proc).
//     Where that can't be told, the port is named and asked about first. So it
//     is for a sign-in page nobody here knows, or one that comes back to another
//     path than its program uses: any text on the screen can name a port and a
//     path, also those of a server of the owner's in the same window.
//   - One GET per sign-in, to a loopback address written as a number. No
//     redirect, no cookie or header of the caller, no proxy.
//   - The code is a secret. Nothing here logs, and no answer repeats the paste
//     or what the program said, only its status.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { findSignins, matchCallback, TOOLS } = require('../public/signin-detect.js');
const { buildPidChildren, subtreePids } = require('./worktrees');
const { hexAddrs } = require('./peer-uid');

const TOTAL_MS = 10000;       // the whole request, however slowly it answers
const LOOK_MS = 4000;         // to find out whose port it is
const MAX_BODY = 64 * 1024;   // read of the answer, all of it, then the connection is dropped
const BACK_ROWS = 300;        // rows above the screen a sign-in may have gone to
const MAX_TEXT = 200 * 1024;  // of the window's text, from its end
const USED_MS = 24 * 3600 * 1000;
const MAX_USED = 2000;
const MAX_AT_ONCE = 8;
const ASKED_MS = 90 * 1000;   // a question waits this long for its yes; the card a little less
const MAX_ASKED = 200;
const MAX_NAME = 40, MAX_PATH = 80; // shown of a program's name, and of a path

const TABLES = ['/proc/net/tcp', '/proc/net/tcp6'];
const LISTEN = /^ *\d+: (\S+) \S+ 0A \S+ \S+ \S+ +\d+ +\d+ (\d+)/gm;

// The local addresses, as the kernel's table writes them, of a socket that would
// get a connection to host:port: this one, or any (both kinds; one on :: takes
// IPv4 as well, unless told not to, which the table doesn't say).
function receivers(host, port) {
  const any4 = hexAddrs('0.0.0.0', port);
  const any6 = `${'0'.repeat(32)}${any4[0].slice(any4[0].indexOf(':'))}`;
  return host === '::1' ? [...hexAddrs('::1', port), any6] : [...hexAddrs(host, port), ...any4, any6];
}

// A file of /proc, to its end. The kernel hands it out in pieces of 4 KB, and
// fs.promises.readFile of node 18 stops after the first: 27 sockets, so that a
// stranger's further down would not be seen.
async function whole(file, encoding) {
  const h = await fs.promises.open(file);
  try {
    const parts = [];
    for (;;) {
      const { bytesRead, buffer } = await h.read(Buffer.alloc(65536), 0, 65536, null);
      if (!bytesRead) return Buffer.concat(parts).toString(encoding);
      parts.push(buffer.subarray(0, bytesRead));
    }
  } finally { await h.close(); }
}
const PROC = { readFile: whole, readdir: fs.promises.readdir, readlink: fs.promises.readlink };

// Whose are the sockets that listen for `hosts` at `port`? pid: the window's
// first process.
// -> { who: 'ours', hosts, inodes, pids }  all of them the window's; hosts: which
//                     of the addresses have one; pids: who holds them
//    { who: 'none' }     nothing listens
//    { who: 'other' }    one is somebody else's, or nobody can be named for it
//    { who: 'unknown' }  can't be told here
async function listeners(pid, hosts, port, { platform = process.platform, files = PROC, children = buildPidChildren, now = Date.now } = {}) {
  if (platform !== 'linux' || !pid) return { who: 'unknown' };
  const texts = [];
  for (const f of TABLES) {
    try { texts.push(await files.readFile(f, 'latin1')); } catch (e) {
      if (e.code !== 'ENOENT') return { who: 'other' };
      if (f === TABLES[0]) return { who: 'unknown' };
    }
  }
  // Every row: several sockets can share one address (SO_REUSEPORT).
  const rows = [];
  for (const t of texts) for (const m of t.matchAll(LISTEN)) rows.push([m[1], m[2]]);
  const inodes = new Set(), there = [];
  for (const h of hosts) {
    const want = new Set(receivers(h, port));
    const mine = rows.filter(([a]) => want.has(a));
    if (mine.length) there.push(h);
    for (const [, inode] of mine) inodes.add(inode);
  }
  if (!there.length) return { who: 'none' };
  const left = new Set([...inodes].map((i) => `socket:[${i}]`)), pids = new Set();
  const until = now() + LOOK_MS;
  // Processes come and go meanwhile. One that can't be looked into (another
  // user's: sudo) proves nothing, so its port is not the window's.
  for (const p of subtreePids([pid], children())) {
    let fds;
    try { fds = await files.readdir(`/proc/${p}/fd`); } catch (_) { continue; }
    for (const fd of fds) {
      if (now() > until) return { who: 'other' };
      let to;
      try { to = await files.readlink(`/proc/${p}/fd/${fd}`); } catch (_) { continue; }
      if (left.delete(to)) pids.add(p);
      if (!left.size) return { who: 'ours', hosts: there, inodes: [...inodes].sort(), pids: [...pids] };
    }
  }
  return { who: 'other' };
}

// What may be shown of a name or path that a program chose.
const brief = (s, max) => { const t = String(s).replace(/[^\x20-\x7e]/g, '?').trim(); return t.length > max ? `${t.slice(0, max - 3)}...` : t; };

// The programs behind these processes, for a question to the person: "node". Not
// the command line, which may hold a secret. The file that runs, as a process can
// call itself anything, and node's calls itself "MainThread".
async function programName(pids, files = PROC) {
  const names = new Set();
  for (const p of pids || []) {
    let n = '';
    try { n = path.basename(await files.readlink(`/proc/${p}/exe`)).replace(/ \(deleted\)$/, ''); } catch (_) {
      try { n = await files.readFile(`/proc/${p}/comm`, 'latin1'); } catch (e) { /* gone */ }
    }
    if (n.trim()) names.add(n.trim());
  }
  return brief([...names].join(', '), MAX_NAME) || 'A program';
}

// How wide the window is, to put a URL together that was broken over rows. 0: not
// known; then only one on a single line counts.
async function windowCols(backend, session, index) {
  try {
    const engine = backend.admin && session === require('./admin-backend').ADMIN_SESSION ? backend.admin.backend : backend;
    if (typeof engine._ls === 'function') return ((await engine._ls()).find((w) => w.target === `${session}:${index}`) || {}).cols || 0;
    const out = await engine._run(['list-panes', '-t', engine._t(`${session}:${index}`), '-F', '#{pane_active}#{window_index}|#{pane_width}']);
    const line = String(out).split(/\r?\n/).find((l) => l.startsWith(`1${index}|`));
    return line ? Number(line.split('|')[1]) || 0 : 0;
  } catch (_) { return 0; }
}

const at = (cb) => `http://${cb.host.includes(':') ? `[${cb.host}]` : cb.host}:${cb.port}`;
const START = 'Paste the whole address of the page your browser could not open.';
// why (matchCallback) -> what to say. where: "http://127.0.0.1:34855", from the
// terminal, never from the paste.
const WHY = {
  'not-a-url': (where) => `${START} It starts with ${where}`,
  'not-loopback': (where) => `This is another page's address. ${START} It starts with ${where}`,
  'other-port': (where) => `This address is not from the sign-in in this terminal. That one starts with ${where}`,
  'other-path': (where) => `This address is not from the sign-in in this terminal. That one starts with ${where}`,
  'no-state': (where) => `This address is not complete. ${START} It starts with ${where}`,
  'other-state': () => 'This is from an earlier attempt. Open the page again.',
  'no-code': () => 'There is no code in this address. Open the page again and approve the sign-in.',
  'too-long': () => 'This is too long for the address of a sign-in.',
  'bad-chars': () => `There are characters in it that no such address has. ${START}`,
  duplicate: () => 'Something is in this address twice, so it was not passed on. Open the page again.',
};
// Of several sign-ins on the screen: the one the paste comes closest to is the
// one to talk about.
const CLOSE = ['not-loopback', 'other-port', 'other-path', 'no-state', 'other-state', 'duplicate', 'no-code'];

const ENDED = [410, 'ENDED', 'The sign-in has ended. Start it again.'];
const OTHER_WINDOW = [409, 'OTHER_WINDOW', 'Another terminal has this number now, so nothing was sent.'];
const NOT_OURS = [409, 'NOT_THIS_TERMINAL', 'Another program listens on that port, not the one in this terminal, so nothing was sent.'];
class Refused extends Error {
  constructor([status, code, error], more = {}) { super(code); this.answer = { status, body: { error, code, ...more } }; }
}

class SigninRelay {
  // facts(session, index) -> { uid, pid } | null, capture(session, index) ->
  // text, cols(session, index) -> number: the window, as the engine sees it.
  // ownPort(port): is it one of Hearthbay's? opened(session, index, facts): the
  // sign-in its program gave to $BROWSER (lib/signin-records.js), or null.
  // nameOf(pids): what to call them.
  constructor({ facts, capture, cols, ownPort, opened = async () => null, whose = listeners, nameOf = programName, connect = net.connect, now = Date.now, totalMs = TOTAL_MS }) {
    Object.assign(this, { facts, capture, cols, ownPort, opened, whose, nameOf, connect, now, totalMs });
    this.busy = new Set();   // windows with one on its way
    this.used = new Map();   // sign-ins passed on: keyed hash -> when that is forgotten
    this.asked = new Map();  // window's uid -> { id, until }: the last question about it
    this.key = crypto.randomBytes(32);
  }

  // text: what was pasted. confirmPort: the port, where the person was asked.
  // -> { status, body }, for the phone. Never throws.
  async pass({ session, index, uid, text, confirmPort }) {
    const window = `${session}:${index}`;
    const refuse = (a, more) => new Refused(a, more).answer;
    if (typeof uid !== 'string' || !uid || uid.length > 200) return refuse([400, 'NO_WINDOW', 'uid required']);
    if (typeof text !== 'string' || !text) return refuse([400, 'NOT_A_URL', START]);
    if (this.busy.has(window) || this.busy.size >= MAX_AT_ONCE) return refuse([409, 'BUSY', 'One is being passed on already. Try again in a moment.']);
    this.busy.add(window);
    try {
      return await this._pass({ session, index, uid, text, confirmPort });
    } catch (e) {
      if (e instanceof Refused) return e.answer;
      // Whatever it is, its text may have the address in it.
      return refuse([500, 'FAILED', 'This could not be passed on. Look at the terminal.']);
    } finally { this.busy.delete(window); }
  }

  async _pass({ session, index, uid, text, confirmPort }) {
    const same = async () => {
      const f = await this.facts(session, index);
      if (!f) throw new Refused([404, 'WINDOW_ENDED', 'That terminal has ended']);
      if (f.uid !== uid) throw new Refused(OTHER_WINDOW);
      return f;
    };
    const facts = await same();
    const [screen, cols, opened] = await Promise.all([this.capture(session, index), this.cols(session, index), this.opened(session, index, facts).catch(() => null)]);
    const { pid } = await same(); // it was this one's text
    const signin = this._find(String(screen).slice(-MAX_TEXT), cols, text, opened);
    const { target } = signin;
    if (this.ownPort(target.port)) throw new Refused([400, 'OWN_PORT', 'That port is Hearthbay\'s own, so nothing was sent.']);

    const hosts = target.host === 'localhost' ? ['127.0.0.1', '::1'] : [target.host];
    const whose = await this._mine(pid, hosts, target.port);
    const what = `${target.port}\n${signin.state}`;
    // That the listener is the window's doesn't say that it is the one that
    // waits: a README can print a "sign-in" that leads to the owner's own server
    // there. Only the person knows, so what gets the answer is named. And the yes
    // is for that one: with another listener there by now, or for something that
    // was not asked, it is asked (again). Where nobody can tell who listens, it is
    // for the port, as the question was.
    const question = whose && `${uid}\n${what}\n${signin.path}\n${whose.inodes}`;
    if (!(whose && signin.known) && !(confirmPort === target.port && (!whose || this._wasAsked(uid, question)))) {
      this._unused(what); // (no question where a yes would change nothing)
      if (whose) this._ask(uid, question);
      const who = whose ? `${await this.nameOf(whose.pids)} listens on port ${target.port} in this terminal.` : `Hearthbay can't tell here which program listens on port ${target.port}.`;
      throw new Refused([409, 'CONFIRM', `${who} Pass the answer on to ${brief(signin.path, MAX_PATH)} there? Only if you started this sign-in yourself.`], { port: target.port });
    }

    // Taken before it is sent: of two at the same moment one is late.
    const free = this._claim(what);
    const t0 = this.now();
    let sent = false;
    let socket = null;
    try {
      for (const host of whose ? whose.hosts : hosts) {
        socket = await this._open(host, target.port, this.totalMs - (this.now() - t0));
        if (socket) break;
      }
      if (!socket) throw new Refused(ENDED);
      // Still the same window, and the same listener as before?
      const f = await same();
      if (whose) {
        const again = await this._mine(f.pid, hosts, target.port);
        if (!again || String(again.inodes) !== String(whose.inodes)) throw new Refused(NOT_OURS);
      }
      const left = this.totalMs - (this.now() - t0);
      if (left <= 0 || socket.destroyed) throw new Refused(ENDED);
      sent = true;
      return answerFor(await get(socket, target, left));
    } finally {
      // Nothing has reached the program: it may be tried again.
      if (!sent) { free(); if (socket) socket.destroy(); }
    }
  }

  // The sign-in in this text that the paste belongs to -> { state, target, path,
  // known }. known: its page is one of TOOLS (signin-detect.js), and it comes back
  // to where that one's program does. The page alone says little: anybody can have
  // a client at Google or AWS, and a text can name any path with it.
  // opened: the one its program gave to $BROWSER. Some print no address, or not
  // all of it (az). It is as good as the text, and no better: only a process of
  // this user in this window has written it, where anything a program shows can
  // stand in the text; and state, listener, own ports and "once" are checked for
  // it in the same way. It counts by itself, and never fills in what is missing
  // in the text.
  _find(screen, cols, pasted, opened) {
    const all = findSignins(screen.replace(/\r/g, '').split('\n'), cols).map((x) => x.signin).filter((s) => s.callback).reverse();
    if (opened && opened.callback) all.push(opened);
    if (!all.length) throw new Refused([404, 'NO_SIGNIN', 'No sign-in in this terminal waits for such an address. Start it again.']);
    let best = null, hit = null;
    for (const s of all) { // the last one first
      const m = matchCallback(s, pasted);
      if (m.ok) {
        // Printed for two pages: the one nobody knows decides.
        hit = hit || { state: s.state, target: m.target, path: s.callback.path, known: true };
        hit.known = hit.known && TOOLS.some((t) => t.id === s.tool && t.back === s.callback.path);
        continue;
      }
      if (!best || CLOSE.indexOf(m.why) > CLOSE.indexOf(best.why)) best = { why: m.why, s };
    }
    // One without a "state" waits at this port as well, or did: its program takes
    // whatever comes, so the state of a text beside it proves nothing. By the port
    // alone: localhost and 127.0.0.1 lead to the same listener.
    const bare = (port) => all.some((s) => !s.state && s.callback.port === port);
    if (hit && bare(hit.target.port)) throw new Refused([400, 'NO_STATE', 'Another sign-in in this terminal waits at the same port and has no "state", so nothing says which of them the address belongs to. It can\'t be passed on.']);
    if (hit) return hit;
    const { why, s } = best;
    if (why === 'no-state' && bare(s.callback.port)) throw new Refused([400, 'NO_STATE', 'This sign-in has no "state", so nothing says that the address belongs to it. It can\'t be passed on.']);
    throw new Refused([why === 'other-state' ? 409 : 400, why.toUpperCase().replace(/-/g, '_'), WHY[why](at(s.callback))]);
  }

  // Is the port the window's? -> { hosts, inodes, pids }, or null where that can't be
  // told; throws where it isn't.
  async _mine(pid, hosts, port) {
    let r;
    // A second look: a process that has just started may be missing in the first.
    for (let look = 0; look < 2; look++) {
      r = await this.whose(pid, hosts, port);
      if (r.who === 'ours') return r;
      if (r.who === 'unknown') return null;
      if (r.who === 'none') break;
    }
    throw new Refused(r.who === 'none' ? ENDED : NOT_OURS);
  }

  _hash(what) { return crypto.createHmac('sha256', this.key).update(what).digest('base64'); }

  // One question for each window, the last. The oldest goes when there are many:
  // that one is only asked again.
  _ask(uid, question) {
    this.asked.delete(uid);
    for (const [k, a] of this.asked) { if (a.until > this.now() && this.asked.size < MAX_ASKED) break; this.asked.delete(k); }
    this.asked.set(uid, { id: this._hash(question), until: this.now() + ASKED_MS });
  }

  _wasAsked(uid, question) {
    const a = this.asked.get(uid);
    return !!a && a.until > this.now() && a.id === this._hash(question);
  }

  // Throws when it was passed on. -> what it is remembered as
  _unused(what) {
    const id = this._hash(what);
    const t = this.now();
    for (const [k, until] of this.used) { if (until > t) break; this.used.delete(k); } // oldest first
    if (this.used.has(id)) throw new Refused([409, 'USED', 'This was passed on already. Look at the terminal, or start the sign-in again.']);
    return id;
  }

  // -> a function that gives it back
  _claim(what) {
    const id = this._unused(what);
    // Never forgets one before its time: that one could then be sent twice.
    if (this.used.size >= MAX_USED) throw new Refused([409, 'BUSY', 'Too many sign-ins were passed on. Try again later.']);
    this.used.set(id, this.now() + USED_MS);
    return () => this.used.delete(id);
  }

  // -> a connected socket, or null
  _open(host, port, ms) {
    return new Promise((resolve) => {
      // A number, so nothing is looked up.
      const s = this.connect({ host, port, family: host === '::1' ? 6 : 4 });
      const timer = setTimeout(() => done(null), Math.max(0, ms));
      const done = (r) => { clearTimeout(timer); if (!r) s.destroy(); resolve(r); };
      s.on('error', () => done(null)); // stays: an error later is nobody's else
      s.once('close', () => done(null));
      s.once('connect', () => done(s));
    });
  }
}

// One GET over this connection. -> its status, or 0: no answer. The rest of the
// answer is read a while longer, so that the program can finish writing it, and
// thrown away.
function get(socket, { host, port, pathAndQuery }, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => end(), ms);
    const end = (status = 0) => { clearTimeout(timer); resolve(status); socket.destroy(); };
    socket.once('close', () => end());
    const req = http.request({
      createConnection: () => socket, method: 'GET', path: pathAndQuery, setHost: false,
      headers: { Host: `${host.includes(':') ? `[${host}]` : host}:${port}`, Accept: 'text/html,*/*', Connection: 'close' },
    });
    // Everything counts that came in, not only the text of the answer: node goes
    // on reading blank lines before it, "103 Early Hints" or the zeros of a length
    // for as long as they come, and says nothing about most of that. So it is
    // counted at the connection. Node reads that by its 'data' events as well; it
    // is listened to here only once node does ('socket' comes right after), as
    // the first listener starts the flow and what came before would be lost.
    req.on('socket', () => socket.on('data', () => { if (socket.bytesRead > MAX_BODY) end(); }));
    req.on('error', () => end());
    req.on('upgrade', () => end());
    req.on('response', (res) => {
      resolve(res.statusCode);
      res.resume();
      res.on('error', () => end());
      res.on('end', () => end());
    });
    req.end();
  });
}

function answerFor(status) {
  if (!status) return { status: 504, body: { error: 'It was passed on, but the program did not answer. Look at the terminal.', code: 'NO_ANSWER' } };
  if (status >= 200 && status < 400) return { status: 200, body: { ok: true, status } };
  return { status: 502, body: { error: `The program did not accept it (${status}). Look at the terminal.`, code: 'ANSWERED', status } };
}

module.exports = { SigninRelay, listeners, receivers, programName, windowCols, BACK_ROWS, MAX_BODY };
