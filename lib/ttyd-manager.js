const { spawn } = require('child_process');
const http = require('http');
const net = require('net');

const PORTS = 31;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// What ttyd says when it can't listen on its port.
const PORT_TAKEN = /ERROR on binding|vhost creation failed/i;

// Diagnose why a freshly-spawned ttyd exited. Pure so it can be unit-tested.
// The headline failure we care about is the ttyd/libwebsockets ABI skew
// (a `brew upgrade libwebsockets` that left the ttyd bottle unable to load its
// evlib_uv event-loop plugin) — it shows up as `failed to load evlib_*` /
// `libwebsockets context creation failed` on stderr and otherwise leaves the
// PWA staring at a blank terminal. See memory ttyd_libwebsockets_skew.
// (On Linux a healthy start names the evlib plugin too: only a failure counts.)
function diagnoseExit(stderr, code, signal) {
  const tail = (stderr || '').trim();
  if (/failed to load evlib|libwebsockets context creation failed/i.test(tail)) {
    const remedy = process.platform === 'darwin'
      ? 'brew upgrade ttyd (or: brew reinstall --build-from-source ttyd)'
      : 'reinstall ttyd so it matches the installed libwebsockets';
    return `ttyd cannot start: libwebsockets/ttyd version skew. Fix: ${remedy}. (${tail.split('\n').pop()})`;
  }
  const how = signal ? `signal ${signal}` : `exit code ${code}`;
  return `ttyd exited immediately (${how})${tail ? `: ${tail.split('\n').pop()}` : ''}`;
}

class TtydManager {
  constructor({ ttydPath, portRangeStart = 7690, fontSize = 28 }) {
    this.ttydPath = ttydPath;
    this.portRangeStart = portRangeStart;
    this.fontSize = fontSize;
    this.processes = new Map(); // key: "session:index" -> entry
    this.taken = new Set(); // ports
    this.nextPort = portRangeStart;
  }

  _key(session, index) {
    return `${session}:${index}`;
  }

  // A port of the range that no ttyd of ours has, not even one on its way out.
  _allocatePort() {
    for (let i = 0; i < PORTS; i++) {
      const port = this.nextPort;
      this.nextPort = port + 1 < this.portRangeStart + PORTS ? port + 1 : this.portRangeStart;
      if (!this.taken.has(port)) { this.taken.add(port); return port; }
    }
    return null;
  }

  // The terminal's ttyd, started unless it runs: { ok, port } once it takes
  // connections, or { ok: false, error } saying why it does not. Each open()
  // is given back with one kill(); two screens can have the same one.
  async open(session, index, timeoutMs = 4000) {
    const key = this._key(session, index);
    let entry = this.processes.get(key);
    // One that has ended by itself: its port leads nowhere.
    if (entry && entry.gone) entry = null;
    if (!entry) {
      entry = { proc: null, port: null, users: 0, started: false, gone: false, exited: false, closed: false, error: null, stderr: '' };
      this.processes.set(key, entry);
      entry.ready = this._start(entry, key, `${session}:${index}`, timeoutMs);
    }
    entry.users++;
    // One that is there already may just have ended, and word of that comes a
    // little later than its port goes. One that is only slow is kept.
    if (entry.started && !(await this._answers(entry.port))) {
      for (let i = 0; i < 10 && !entry.gone; i++) await sleep(50);
      if (entry.gone) return this.open(session, index, timeoutMs);
    }
    const ready = await entry.ready;
    if (!ready.ok) this._stop(key, entry);
    return ready;
  }

  async _start(entry, key, target, timeoutMs) {
    // Something else can have the port, a ttyd left by an earlier server for
    // one: its answers would pass for ours, and show another terminal. A port
    // that some connection goes out from takes none and can't be had either:
    // only ttyd finds that out.
    for (let i = 0; i < PORTS; i++) {
      const port = this._allocatePort();
      if (port === null) break;
      if (await this._portOpen(port)) { this.taken.delete(port); continue; }
      if (entry.closed) { this.taken.delete(port); return { ok: false, error: 'closed' }; }
      this._spawn(entry, key, port, target);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (entry.exited) break;
        if (await this._answers(port) && !entry.exited) { entry.started = true; return { ok: true, port }; }
        await sleep(50);
      }
      if (entry.exited && entry.portTaken && !entry.closed) continue;
      if (entry.exited) return { ok: false, error: entry.error };
      return { ok: false, error: `ttyd did not start listening on port ${port} within ${timeoutMs}ms` };
    }
    return { ok: false, error: `No free port for ttyd between ${this.portRangeStart} and ${this.portRangeStart + PORTS - 1}` };
  }

  _spawn(entry, key, port, target) {
    Object.assign(entry, { port, exited: false, portTaken: false, error: null, stderr: '' });
    const args = [
      '-W',
      '-t', `fontSize=${this.fontSize}`,
      '-i', '127.0.0.1',
      '-p', String(port),
      '-b', `/term/${port}`,
      'tmux', 'attach-session', '-t', target,
    ];
    // Pipe stderr (was 'ignore') so we can surface why ttyd died instead of
    // leaving the client with a blank terminal and no signal.
    const proc = entry.proc = spawn(this.ttydPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: false,
    });
    proc.stderr.on('data', (d) => {
      // Keep a bounded tail — enough for the libwebsockets banner + error.
      entry.stderr = (entry.stderr + d.toString()).slice(-2000);
    });
    let over = false;
    const ended = (error) => {
      if (over) return;
      over = true;
      entry.exited = true;
      entry.error = error;
      this.taken.delete(port);
      entry.portTaken = PORT_TAKEN.test(entry.stderr);
      if (entry.portTaken && !entry.started) return; // _start goes on with the next port
      if (entry.started && !entry.closed) console.error(`ttyd for ${key} on port ${port} ended by itself: ${error}`);
      // The window may have been opened again since: that one is not this one.
      if (this.processes.get(key) === entry) this.processes.delete(key);
    };
    proc.on('exit', () => { if (entry.started) entry.gone = true; });
    // 'close', not 'exit': by then all it said has been read.
    proc.on('close', (code, signal) => ended(diagnoseExit(entry.stderr, code, signal)));
    proc.on('error', (err) => {
      console.error(`ttyd spawn error for ${key}:`, err.message);
      ended(`ttyd failed to launch: ${err.message}`);
    });
  }

  _stop(key, entry) {
    entry.closed = true;
    if (entry.proc && !entry.exited) entry.proc.kill();
    if (this.processes.get(key) === entry) this.processes.delete(key);
  }

  // Is it a ttyd that takes connections there? One that is only made says little:
  // Linux may give it the very port it goes to as its own, when nobody listens on
  // that yet, and it is then connected to itself.
  _answers(port) {
    return new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: `/term/${port}/token`, agent: false, timeout: 500 }, (res) => {
        resolve(res.statusCode === 200 || /^ttyd/.test(res.headers.server || ''));
        req.destroy();
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => req.destroy());
    });
  }

  _portOpen(port) {
    return new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port }, () => {
        sock.destroy();
        resolve(true);
      });
      sock.on('error', () => {
        sock.destroy();
        resolve(false);
      });
      sock.setTimeout(500, () => {
        sock.destroy();
        resolve(false);
      });
    });
  }

  // One screen is done with it. The last one ends it.
  kill(session, index) {
    const key = this._key(session, index);
    const entry = this.processes.get(key);
    if (entry && --entry.users <= 0) this._stop(key, entry);
  }

  killAll() {
    for (const [key, entry] of this.processes) this._stop(key, entry);
  }

  status() {
    const active = {};
    for (const [key, entry] of this.processes) {
      active[key] = { port: entry.port };
    }
    return active;
  }
}

module.exports = TtydManager;
module.exports.diagnoseExit = diagnoseExit;
