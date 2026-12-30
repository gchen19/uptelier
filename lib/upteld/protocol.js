// upteld wire protocol (#133), shared by the daemon, the `uptel` CLI and the
// server's UpteldBackend (#134).
//
// Transport-agnostic: everything here works on a byte stream. Only pipePath()
// knows the transport (a Windows named pipe, a Unix socket elsewhere).
//
// Frame: [type u8][len u32BE][payload]
//   type 1 = JSON control message (UTF-8)
//   type 2 = raw terminal data (input client->daemon, output daemon->client)
//
// Handshake (mutual HMAC challenge-response; the token never crosses the pipe):
//   C -> S  {op:'hello', protocol, version, nonce: cN}
//   S -> C  {op:'challenge', nonce: sN, proof: HMAC(token, 'hearthd-server', cN, sN)}
//   C       verifies the server proof; on mismatch it closes without answering
//   C -> S  {op:'auth', proof: HMAC(token, 'hearthd-client', cN, sN)}
//   S -> C  {op:'welcome', protocol, minProtocol, version, pid, ns, ops}
// The role labels keep one side's proof from being replayed as the other's, so
// a pipe squatter (only possible before upteld binds the name — Node binds the
// first pipe instance exclusively) learns nothing it can use, and the daemon
// sends no session data to anyone who has not proven the token.
//
// Requests carry a client-chosen `id`; replies echo it as {re: op, id, ...} and
// carry `error` (+ `code`) on failure. Unsolicited daemon messages carry `ev`.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stateHome } = require('../old-names');

// Bump PROTOCOL on any incompatible wire change. A daemon accepts clients with
// protocol >= MIN_PROTOCOL; clients must tolerate an older running daemon
// (restarting upteld kills every session), so they feature-gate on the
// `ops` list in the welcome instead of insisting on a version match.
const PROTOCOL = 1;
const MIN_PROTOCOL = 1;
// Daemon implementation version. Part of the staged install path, together
// with a content hash of the staged files (see stage.js).
const DAEMON_VERSION = '0.1.0';

const T_JSON = 1;
const T_DATA = 2;
const HEADER = 5;
// Frame size caps. Pre-auth frames are tiny (a hello/auth JSON); anything
// bigger is hostile and the connection is dropped before buffering it.
const MAX_FRAME_PREAUTH = 4 * 1024;
const MAX_FRAME = 32 * 1024 * 1024;

const NS_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const DEFAULT_NS = 'default';

function validNs(ns) {
  if (!NS_RE.test(String(ns || ''))) throw new Error(`invalid upteld namespace: ${JSON.stringify(ns)}`);
  return ns;
}

function userTag() {
  let u = 'user';
  try { u = os.userInfo().username || u; } catch (_) { /* no passwd entry */ }
  return u.replace(/[^A-Za-z0-9_.-]/g, '_');
}

// Where the daemon listens, best first. On Unix that is next to its token: the
// temp folder is not the same for every shell and service of one user ($TMPDIR),
// gets cleaned, and lets other users take the name.
//
// The daemon was called hearthd. Where its token for a namespace is there, that
// name stays in use for the token, the log and the socket or pipe: a daemon that
// runs is found whichever version started it, and there are never two, each with
// half of the terminals. A new state folder has the new name.
function stem(ns, stateDir) {
  const has = (name) => fs.existsSync(path.join(stateDir, `${name}-${ns}.token`));
  return !has('upteld') && has('hearthd') ? 'hearthd' : 'upteld';
}

const MAX_SOCKET_PATH = 100; // the system limit is 104 to 108 bytes
function pipePaths(ns, stateDir = defaultStateDir()) {
  validNs(ns);
  const dir = path.resolve(stateDir);
  const name = stem(ns, dir);
  if (process.platform === 'win32') return [`\\\\.\\pipe\\${name}-${userTag()}-${ns}`];
  const own = path.join(dir, `${name}-${ns}.sock`);
  // For a folder too deep, or on a filesystem that has no sockets.
  const tag = crypto.createHash('sha256').update(`${dir}\0${ns}`).digest('hex').slice(0, 16);
  const short = `/tmp/${name}-${process.getuid()}-${tag}.sock`;
  return Buffer.byteLength(own) <= MAX_SOCKET_PATH ? [own, short] : [short];
}
function pipePath(ns, stateDir) { return pipePaths(ns, stateDir)[0]; }

// Where a daemon from before that listens. It may still be running: only
// closing its windows ends it.
function legacyPipes(ns) {
  if (process.platform === 'win32') return [];
  const name = `hearthd-${userTag()}-${validNs(ns)}.sock`;
  return [...new Set([path.join(os.tmpdir(), name), path.join('/tmp', name)])];
}

// Is this user's daemon (or what a dead one left) at that path? Anybody can put
// something in /tmp, and make every command wait for its answer.
function ownSocket(file) {
  if (process.platform === 'win32') return true;
  try { return fs.lstatSync(file).uid === process.getuid(); } catch (_) { return false; }
}

function defaultStateDir() {
  return process.env.UPTELD_STATE_DIR || stateHome();
}

function paths({ ns = DEFAULT_NS, stateDir = defaultStateDir() } = {}) {
  validNs(ns);
  const [pipe, fallbackPipe = null] = pipePaths(ns, stateDir);
  const name = stem(ns, stateDir);
  return {
    ns,
    stateDir,
    pipe,
    fallbackPipe,
    legacyPipes: legacyPipes(ns),
    token: path.join(stateDir, `${name}-${ns}.token`),
    log: path.join(stateDir, `${name}-${ns}.log`),
    stageRoot: path.join(stateDir, 'upteld'),
    stageRootBefore: path.join(stateDir, 'hearthd'),
  };
}

// --- token -----------------------------------------------------------------

// Read the per-user token, creating it if absent. Creation is race-free: the
// token is written to a private temp file and hard-linked into place, which
// fails with EEXIST if another process (a second autostarting client, or a
// daemon that lost the bind race) got there first — then we read theirs. A
// plain write could clobber a token a running daemon already loaded.
// Windows ignores `mode`; the file inherits the user profile's ACL (owner,
// SYSTEM, Administrators), which is what keeps it private there.
// An empty file (disk full, a cut-off restore) is no token: it is moved out of
// the way. An empty one would let anybody in.
function ensureToken(file) {
  for (let i = 0; i < 20; i++) {
    const t = readOrCreateToken(file);
    if (t) return t;
    const aside = `${file}.empty-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(file, aside);
      // Someone else may have put a good one there in between.
      if (fs.readFileSync(aside, 'utf8').trim()) { try { fs.linkSync(aside, file); } catch (_) { /* and again */ } }
      fs.unlinkSync(aside);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  throw new Error(`cannot create the upteld token file: ${file}`);
}

function readOrCreateToken(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('hex');
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, token, { mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
    return token;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return fs.readFileSync(file, 'utf8').trim();
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) { /* already gone */ }
  }
}

function readToken(file) {
  const t = fs.readFileSync(file, 'utf8').trim();
  if (!t) throw new Error(`empty upteld token file: ${file}`);
  return t;
}

// --- auth ------------------------------------------------------------------

const NONCE_RE = /^[0-9a-f]{64}$/;
const newNonce = () => crypto.randomBytes(32).toString('hex');

function proof(token, role, clientNonce, serverNonce) {
  return crypto.createHmac('sha256', token)
    .update(`${role}\0${clientNonce}\0${serverNonce}`)
    .digest('hex');
}
// Part of the protocol, not names: a daemon from before upteld checks the same.
const serverProof = (token, cN, sN) => proof(token, 'hearthd-server', cN, sN);
const clientProof = (token, cN, sN) => proof(token, 'hearthd-client', cN, sN);

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

// --- framing ---------------------------------------------------------------

function frame(type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const h = Buffer.allocUnsafe(HEADER);
  h[0] = type;
  h.writeUInt32BE(body.length, 1);
  return Buffer.concat([h, body], HEADER + body.length);
}
const jsonFrame = (obj) => frame(T_JSON, JSON.stringify(obj));
const dataFrame = (buf) => frame(T_DATA, Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8'));

class ProtocolError extends Error {
  constructor(message) { super(message); this.code = 'EPROTO'; }
}

// Incremental decoder. push(chunk) calls onFrame(kind, value) for every
// complete frame, kind 'json' (parsed object) or 'data' (Buffer). Throws
// ProtocolError on an unknown type, an oversized frame or bad JSON; callers
// drop the connection. maxFrame can be raised after auth (setMaxFrame).
class Decoder {
  constructor(onFrame, { maxFrame = MAX_FRAME } = {}) {
    this.onFrame = onFrame;
    this.maxFrame = maxFrame;
    this.chunks = [];
    this.size = 0;
    this.need = 0;
  }

  setMaxFrame(n) { this.maxFrame = n; }

  push(chunk) {
    this.chunks.push(chunk);
    this.size += chunk.length;
    // A large frame arriving in many small chunks: don't re-concatenate on
    // every chunk, wait until the whole frame is here.
    if (this.need && this.size < this.need) return;
    this.need = 0;
    while (this.size >= HEADER) {
      let buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.size);
      const type = buf[0];
      const len = buf.readUInt32BE(1);
      if (type !== T_JSON && type !== T_DATA) throw new ProtocolError(`unknown frame type ${type}`);
      if (len > this.maxFrame) throw new ProtocolError(`frame too large (${len} > ${this.maxFrame})`);
      if (buf.length < HEADER + len) { this.chunks = [buf]; this.need = HEADER + len; return; }
      const body = buf.subarray(HEADER, HEADER + len);
      buf = buf.subarray(HEADER + len);
      this.chunks = buf.length ? [buf] : [];
      this.size = buf.length;
      if (type === T_JSON) {
        let obj;
        try { obj = JSON.parse(body.toString('utf8')); } catch (_) { throw new ProtocolError('bad JSON frame'); }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new ProtocolError('JSON frame is not an object');
        this.onFrame('json', obj);
      } else {
        // Copy: body is a view into a buffer we keep slicing.
        this.onFrame('data', Buffer.from(body));
      }
    }
  }
}

module.exports = {
  PROTOCOL,
  MIN_PROTOCOL,
  DAEMON_VERSION,
  DEFAULT_NS,
  T_JSON,
  T_DATA,
  MAX_FRAME,
  MAX_FRAME_PREAUTH,
  NONCE_RE,
  validNs,
  userTag,
  pipePath,
  legacyPipes,
  ownSocket,
  defaultStateDir,
  paths,
  ensureToken,
  readToken,
  newNonce,
  serverProof,
  clientProof,
  safeEqualHex,
  frame,
  jsonFrame,
  dataFrame,
  Decoder,
  ProtocolError,
};
