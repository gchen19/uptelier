'use strict';

// Which user is at the other end of a connection from this machine (Linux).
//
// HEARTHBAY_REQUIRE_TS_USER believes a header that `tailscale serve` adds. The
// port is on loopback, so nobody outside can reach it past the proxy; but every
// other user, service and host-network container of this machine can, and the
// header holds a login name, not a secret. The kernel knows whose socket it is.
//
//   await trusted(socket) -> true   the proxy's (root, or whoever runs
//                                   tailscaled), or this user's own
//                            false  somebody else's, or closed before we looked
//                            null   can't be told here (not Linux, not loopback)
//
// Asked only for a request that names the right user, and once per connection.
// The kernel writes its whole table for one question, so all who ask meanwhile
// share the next reading, and a long table is read less often: otherwise
// somebody who opens thousands of connections would hold up every terminal.
//
// It can't tell root in a container apart from root. Against that only a port
// that isn't there helps: see security.md.

const fs = require('fs');
const os = require('os');

const ESTABLISHED = '01';
const LOOPBACK = /^(::ffff:)?127\.|^::1$/;
const TAILSCALED = ['/run/tailscale/tailscaled.sock', '/var/run/tailscale/tailscaled.sock'];
const TABLES = ['/proc/net/tcp', '/proc/net/tcp6'];

// An address as /proc/net/tcp{,6} writes it: 32-bit words, each in the byte
// order of the machine.
const LITTLE = os.endianness() === 'LE';
const word = (b) => (LITTLE ? [...b].reverse() : [...b]).map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
function hexAddrs(address, port) {
  const p = `:${Number(port).toString(16).padStart(4, '0').toUpperCase()}`;
  if (address === '::1') return [`${'0'.repeat(24)}${word([0, 0, 0, 1])}${p}`];
  const v4 = word(address.replace(/^::ffff:/, '').split('.').map(Number));
  return [`${v4}${p}`, `${'0'.repeat(16)}${word([0, 0, 255, 255])}${v4}${p}`];
}

// -> Map "local remote" -> { st, uid }
function parseTable(text) {
  const rows = new Map();
  for (const m of text.matchAll(/^ *\d+: (\S+) (\S+) (\S\S) \S+ \S+ \S+ +(\d+)/gm)) rows.set(`${m[1]} ${m[2]}`, { st: m[3], uid: Number(m[4]) });
  return rows;
}

// -> rows, or null where this system has no such table. Any other failure (no
// file handles left, say) is an error: whoever caused it is not let in by it.
async function readTables(read = fs.promises.readFile) {
  const parts = await Promise.all(TABLES.map((f) => read(f, 'latin1').catch((e) => { if (e.code === 'ENOENT') return null; throw e; })));
  if (parts[0] === null) return null;
  const t0 = performance.now();
  const rows = parseTable(parts.join('\n'));
  readTables.took = performance.now() - t0;
  return rows;
}

// fn, one at a time: calls get the result of a run that begins after them, and
// it rests four times as long as rest() says it kept the server busy.
function shared(fn, rest = () => 0) {
  let last = Promise.resolve(), waiting = null;
  return () => {
    if (!waiting) {
      waiting = last.then(() => { waiting = null; return fn(); });
      last = waiting.then(() => {}, () => {}).then(() => new Promise((r) => { const ms = rest() * 4; if (ms >= 1) setTimeout(r, ms); else r(); }));
    }
    return waiting;
  };
}
const nextTables = shared(readTables, () => readTables.took || 0);

function trustedUids(stat = fs.statSync) {
  const out = new Set([0]);
  if (process.getuid) out.add(process.getuid());
  for (const f of TAILSCALED) { try { out.add(stat(f).uid); } catch (_) { /* not there */ } }
  return out;
}

// WSL hands on connections from Windows' own loopback: their other end is in no
// table here.
const inWsl = () => process.platform === 'linux' && /microsoft/i.test(os.release());

async function peerTrusted(socket, { tables = nextTables, uids = trustedUids, platform = process.platform, wsl = inWsl() } = {}) {
  const { remoteAddress: ra, remotePort: rp, localAddress: la, localPort: lp } = socket;
  if (platform !== 'linux') return null;
  if (!ra || !la) return false; // closed already
  if (!LOOPBACK.test(ra)) return null;
  const us = hexAddrs(la, lp), them = hexAddrs(ra, rp);
  const row = (t, a, b) => { for (const x of a) for (const y of b) { const r = t.get(`${x} ${y}`); if (r) return r; } return null; };
  // A long table is written in pieces and may miss a line: look again.
  for (let look = 0; look < 3; look++) {
    let t;
    try { t = await tables(); } catch (_) { return false; }
    if (!t) return null;
    const theirs = row(t, them, us);
    // A socket whose program has closed it belongs to nobody, which reads as
    // uid 0. Only one still open says whose it is.
    if (theirs) return theirs.st === ESTABLISHED && uids().has(theirs.uid);
    const ours = row(t, us, them);
    if (ours && ours.st !== ESTABLISHED) return false;
  }
  return wsl ? null : false;
}

const answers = new WeakMap(); // socket -> Promise
function trusted(socket) {
  if (!socket) return Promise.resolve(false);
  let a = answers.get(socket);
  if (!a) answers.set(socket, a = peerTrusted(socket));
  return a;
}

module.exports = { peerTrusted, parseTable, hexAddrs, trustedUids, shared, trusted };
