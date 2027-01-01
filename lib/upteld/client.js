// upteld client (#133/#135): the importable API the `uptel` CLI and the
// server's UpteldBackend (#134) talk to upteld through.
//
//   const { connect } = require('./lib/upteld/client');
//   const c = await connect({ ns: 'default' });     // autostarts upteld
//   const { windows } = await c.ls();
//   const { target } = await c.newWindow({ session: 'main', cmd: 'pwsh.exe', cwd });
//   c.on('data', (buf) => ...);                     // output of the attached window
//   c.on('exit', ({ target, exitCode }) => ...);    // attached window exited
//   await c.attach(target, { cols, rows });         // snapshot arrives as 'data'
//   c.write('ls\r'); c.resize(100, 30); await c.detach();
//   c.close();
//
// One connection attaches to at most one window at a time (attach replaces the
// previous attachment); open one client per attached view. Requests carry ids,
// so replies are matched exactly, never by FIFO order.
//
// Compatibility: upteld is long-lived and restarting it kills every session,
// so a newer client must work with an older running daemon. Check
// `client.supports(op)` (from the daemon's welcome) before using an op newer
// than protocol 1; request() rejects an unsupported op with code EUNSUPPORTED
// rather than sending it.

const net = require('net');
const { EventEmitter } = require('events');
const P = require('./protocol');

const DEFAULT_CONNECT_TIMEOUT_MS = 20000;
const HANDSHAKE_TIMEOUT_MS = 10000;
const RETRY_MS = 150;

class UpteldClientError extends Error {
  constructor(message, code, extra) { super(message); this.code = code; Object.assign(this, extra); }
}

function defaultNs() {
  return process.env.UPTELD_NS || P.DEFAULT_NS;
}

// Open the pipe. Resolves with the socket, rejects with the net error.
function openSocket(pipe) {
  return new Promise((resolve, reject) => {
    const s = net.connect(pipe);
    const onErr = (e) => reject(e);
    s.once('error', onErr);
    s.once('connect', () => { s.off('error', onErr); resolve(s); });
  });
}

// Run the mutual-auth handshake on an open socket. Resolves with
// { sock, decoder, welcome }; the decoder keeps the bytes that followed the
// welcome so nothing is lost when the client takes over.
function handshake(sock, token) {
  return new Promise((resolve, reject) => {
    const cN = P.newNonce();
    let sN = null;
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.off('data', onData);
      sock.off('close', onClose);
      if (err) { sock.destroy(); reject(err); } else resolve(val);
    };
    const timer = setTimeout(() => finish(new UpteldClientError('upteld handshake timed out', 'ETIMEDOUT')), HANDSHAKE_TIMEOUT_MS);
    const pending = [];
    const decoder = new P.Decoder((kind, m) => {
      if (done) { pending.push([kind, m]); return; }
      if (kind !== 'json') return finish(new UpteldClientError('upteld sent data before auth', 'EPROTO'));
      if (!sN) {
        if (m.op !== 'challenge' || typeof m.nonce !== 'string' || !P.NONCE_RE.test(m.nonce)) {
          return finish(new UpteldClientError('bad upteld challenge', 'EPROTO'));
        }
        // The daemon proves it knows the token before we prove anything.
        if (!P.safeEqualHex(m.proof, P.serverProof(token, cN, m.nonce))) {
          return finish(new UpteldClientError(
            'the upteld pipe is held by a process that does not know the token (stale token file, or a pipe squatter)', 'EAUTH'));
        }
        sN = m.nonce;
        sock.write(P.jsonFrame({ op: 'auth', proof: P.clientProof(token, cN, sN) }));
        return;
      }
      if (m.op !== 'welcome') return finish(new UpteldClientError('bad upteld welcome', 'EPROTO'));
      if (!(Number(m.protocol) >= 1)) return finish(new UpteldClientError(`unsupported upteld protocol ${m.protocol}`, 'EPROTO'));
      if (Number(m.minProtocol) > P.PROTOCOL) {
        return finish(new UpteldClientError(
          `running upteld ${m.version} needs protocol >= ${m.minProtocol}; this client speaks ${P.PROTOCOL}`, 'EVERSION'));
      }
      finish(null, { sock, decoder, welcome: m, pending });
    }, { maxFrame: P.MAX_FRAME });
    const onData = (chunk) => {
      try { decoder.push(chunk); } catch (e) { finish(e); }
    };
    const onClose = () => finish(new UpteldClientError(
      sN ? 'upteld rejected our token (stale token file?)' : 'upteld closed the connection during the handshake', 'EAUTH'));
    sock.on('data', onData);
    sock.on('close', onClose);
    sock.on('error', () => { /* close follows */ });
    sock.write(P.jsonFrame({ op: 'hello', protocol: P.PROTOCOL, version: P.DAEMON_VERSION, nonce: cN }));
  });
}

class UpteldClient extends EventEmitter {
  constructor({ sock, decoder, welcome, pending }, info) {
    super();
    this.sock = sock;
    this.server = welcome; // { protocol, minProtocol, version, pid, ns, ops }
    this.ns = info.ns;
    this.stateDir = info.stateDir;
    this.attached = null; // target of the current attachment
    this.closed = false;
    this._seq = 0;
    this._waiting = new Map(); // id -> { resolve, reject, op }
    decoder.onFrame = (kind, m) => this._onFrame(kind, m);
    sock.on('data', (chunk) => {
      try { decoder.push(chunk); } catch (e) { sock.destroy(e); }
    });
    sock.on('error', () => { /* close follows */ });
    sock.on('close', () => this._onClose());
    for (const [kind, m] of pending) this._onFrame(kind, m);
  }

  supports(op) {
    return Array.isArray(this.server.ops) && this.server.ops.includes(op);
  }

  _onFrame(kind, m) {
    if (kind === 'data') { this.emit('data', m); return; }
    if (m.re !== undefined && m.id !== undefined && this._waiting.has(m.id)) {
      const w = this._waiting.get(m.id);
      this._waiting.delete(m.id);
      if (m.error !== undefined) { w.reject(new UpteldClientError(m.error, m.code || 'EUPTELD', { op: w.op })); return; }
      const { re: _re, id: _id, ...body } = m;
      w.resolve(body);
      return;
    }
    if (m.ev) {
      if (m.ev === 'exit' && this.attached === m.target) this.attached = null;
      this.emit('event', m);
      this.emit(m.ev, m);
    }
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    this.attached = null;
    const err = new UpteldClientError('upteld connection closed', 'ECLOSED');
    for (const w of this._waiting.values()) w.reject(err);
    this._waiting.clear();
    this.emit('close');
  }

  // Send a request and resolve with the daemon's reply (rejects with
  // err.code set on an error reply, EUNSUPPORTED, or ECLOSED).
  request(op, args = {}) {
    if (this.closed) return Promise.reject(new UpteldClientError('upteld connection closed', 'ECLOSED'));
    if (!this.supports(op)) {
      return Promise.reject(new UpteldClientError(
        `running upteld ${this.server.version} does not support '${op}' (run \`uptel upgrade\`)`, 'EUNSUPPORTED'));
    }
    const id = ++this._seq;
    return new Promise((resolve, reject) => {
      this._waiting.set(id, { resolve, reject, op });
      this.sock.write(P.jsonFrame({ ...args, op, id }));
    });
  }

  // Fire-and-forget request (no id, so the daemon sends no reply).
  notify(op, args = {}) {
    if (this.closed || !this.supports(op)) return false;
    this.sock.write(P.jsonFrame({ ...args, op }));
    return true;
  }

  ls() { return this.request('ls').then((r) => r.windows); }
  // opts: { session, name, cmd, args, cwd, cols, rows, env } -> { target, window }
  newWindow(opts = {}) { return this.request('new', opts); }
  kill(target) { return this.request('kill', { target }); }
  // Type into any window, attached or not (does not change the size owner).
  // appCursor: what to send instead while the program has application cursor
  // keys on (an older daemon ignores it).
  // line: a whole command; a shell that is still starting gets it at its first prompt.
  input(target, data, { appCursor, line } = {}) {
    return this.request('input', { target, data: String(data), ...(line && { line: true }), ...(appCursor !== undefined && appCursor !== data ? { appCursor } : {}) });
  }
  screen(target) { return this.request('screen', { target }); }
  log(target) { return this.request('log', { target }); }
  stats() { return this.request('stats'); }
  // opts: { ifIdle } — with ifIdle the daemon refuses (EBUSY) while windows exist.
  shutdown(opts = {}) { return this.request('shutdown', opts); }

  // Attach this connection to a window. The reply resolves before the
  // snapshot, which arrives as the first 'data' event; live output follows.
  // scrollback: lines of history to include in the snapshot (default none;
  // a daemon that predates the option ignores it).
  // passive: watch without taking the window's size (needs has('passive-attach');
  // an older daemon would ignore the flag and resize the window).
  async attach(target, { cols, rows, scrollback, passive } = {}) {
    const r = await this.request('attach', { target, cols, rows, scrollback, ...(passive ? { passive: true } : {}) });
    this.attached = r.target;
    return r;
  }

  // An administrator upteld (guard.js): the passphrase -> { grant, idleMs }.
  // This connection is unlocked too; others pass the grant to connect().
  // 'locked' is emitted when the grant ends.
  unlock(passphrase) { return this.request('unlock', { passphrase }); }

  // An ability the daemon announced in its welcome (daemon.js FEATURES).
  has(feature) { return Array.isArray(this.server && this.server.features) && this.server.features.includes(feature); }

  async detach() {
    this.attached = null;
    await this.request('detach');
  }

  // Input to the attached window. Typing makes this client the size owner.
  write(data) {
    if (this.closed) return false;
    return this.sock.write(P.dataFrame(Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')));
  }

  // Report this client's size; it applies when this client is the size owner.
  resize(cols, rows) { return this.notify('resize', { cols, rows }); }

  // Nobody is looking here now: another client may have the size. A daemon
  // that can't do it leaves things as they are.
  yieldSize() { if (this.has('yield')) this.notify('yield', {}); }

  // Send the screen again, as one 'data' event.
  redraw() { if (this.has('redraw')) this.notify('redraw', {}); }

  close() {
    if (!this.closed) this.sock.end();
    this.sock.destroy();
  }
}

// Nobody is listening: no such pipe, or (Unix) the socket file a daemon that
// crashed left behind. The next daemon to start replaces that file.
const notRunning = (e) => e.code === 'ENOENT' || (process.platform !== 'win32' && e.code === 'ECONNREFUSED');

// Windows keeps an ordinary program away from the pipe of an elevated one.
// (An administrator upteld opens its own pipe: --open-pipe.)
function refused(e, ns, platform = process.platform) {
  if (platform !== 'win32' || !['EPERM', 'EACCES'].includes(e.code) || ns.endsWith('-admin')) return e;
  return new UpteldClientError('the terminal service was started as administrator, so Uptelier can\'t reach it. '
    + 'End it, with its terminals, from an elevated PowerShell in Uptelier\'s folder: '
    + `node bin\\uptel ${ns === 'default' ? '' : `--ns=${ns} `}shutdown`, 'EELEVATED');
}

// Connect (and authenticate) to upteld.
//   opts.ns         namespace (default $UPTELD_NS or 'default')
//   opts.stateDir   token/log/stage dir (default $UPTELD_STATE_DIR or ~/.uptelier)
//   opts.autostart  start upteld if it isn't running (default true unless
//                   UPTELD_NO_AUTOSTART=1)
//   opts.spawnMode  'wmi' (default on Windows: escapes job objects) or 'detached'
//   opts.grant      from unlock(), for an administrator upteld
//   opts.timeoutMs  how long to wait for an autostarted daemon
// Rejects with code ENOTRUNNING when upteld isn't running and autostart is off.
async function connect(opts = {}) {
  const ns = P.validNs(opts.ns || defaultNs());
  const stateDir = opts.stateDir || P.defaultStateDir();
  const autostart = opts.autostart !== undefined ? opts.autostart : process.env.UPTELD_NO_AUTOSTART !== '1';
  const paths = P.paths({ ns, stateDir });
  const info = { ns, stateDir };

  const tryOnce = async () => {
    let first = null;
    for (const pipe of [paths.pipe, paths.fallbackPipe].filter((p) => p && (p === paths.pipe || P.ownSocket(p)))) {
      try { return await tryPipe(pipe); } catch (e) { if (!notRunning(e)) throw e; first = first || e; }
    }
    throw first;
  };
  const tryPipe = async (pipe) => {
    const sock = await openSocket(pipe).catch((e) => { throw refused(e, ns); });
    let token;
    try { token = P.ensureToken(paths.token); } catch (e) { sock.destroy(); throw e; }
    const c = new UpteldClient(await handshake(sock, token), info);
    if (opts.grant && c.has('guard')) {
      try { await c.request('grant', { grant: opts.grant }); } catch (e) { c.close(); throw e; }
    }
    return c;
  };

  try {
    return await tryOnce();
  } catch (e) {
    if (!notRunning(e)) throw e;
    if (!autostart) throw new UpteldClientError(`upteld is not running (namespace ${ns})`, 'ENOTRUNNING');
  }

  const { startDaemon } = require('./autostart');
  const started = startDaemon({ ns, stateDir, mode: opts.spawnMode });
  if (opts.onAutostart) opts.onAutostart(started);
  const deadline = Date.now() + (opts.timeoutMs || DEFAULT_CONNECT_TIMEOUT_MS);
  for (;;) {
    await new Promise((r) => setTimeout(r, RETRY_MS));
    try {
      return await tryOnce();
    } catch (e) {
      if (!notRunning(e) || Date.now() > deadline) {
        if (notRunning(e)) {
          throw new UpteldClientError(`upteld did not come up (namespace ${ns}); see ${paths.log}`, 'ESTART');
        }
        throw e;
      }
    }
  }
}

module.exports = { connect, UpteldClient, UpteldClientError, handshake, defaultNs, refused };
