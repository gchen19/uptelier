const { spawn } = require('child_process');
const net = require('net');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Diagnose why a freshly-spawned ttyd exited. Pure so it can be unit-tested.
// The headline failure we care about is the ttyd/libwebsockets ABI skew
// (a `brew upgrade libwebsockets` that left the ttyd bottle unable to load its
// evlib_uv event-loop plugin) — it shows up as `failed to load evlib_*` /
// `libwebsockets context creation failed` on stderr and otherwise leaves the
// PWA staring at a blank terminal. See memory ttyd_libwebsockets_skew.
function diagnoseExit(stderr, code, signal) {
  const tail = (stderr || '').trim();
  if (/evlib|libwebsockets context creation failed/i.test(tail)) {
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
    // Last failure per key, kept after the process is removed from `processes`
    // so a readiness check that races the exit can still report the reason.
    this.lastError = new Map();
    this.nextPort = portRangeStart;
  }

  _key(session, index) {
    return `${session}:${index}`;
  }

  _allocatePort() {
    const port = this.nextPort;
    this.nextPort++;
    if (this.nextPort > this.portRangeStart + 30) {
      this.nextPort = this.portRangeStart;
    }
    // Skip ports already in use
    const usedPorts = new Set([...this.processes.values()].map((e) => e.port));
    while (usedPorts.has(this.nextPort) && usedPorts.size < 30) {
      this.nextPort++;
      if (this.nextPort > this.portRangeStart + 30) {
        this.nextPort = this.portRangeStart;
      }
    }
    return port;
  }

  spawn(session, index) {
    const key = this._key(session, index);
    const existing = this.processes.get(key);
    if (existing) {
      return existing.port;
    }

    const port = this._allocatePort();
    const args = [
      '-W',
      '-t', `fontSize=${this.fontSize}`,
      '-i', '127.0.0.1',
      '-p', String(port),
      '-b', `/term/${port}`,
      'tmux', 'attach-session', '-t', `${session}:${index}`,
    ];
    // Pipe stderr (was 'ignore') so we can surface why ttyd died instead of
    // leaving the client with a blank terminal and no signal.
    const proc = spawn(this.ttydPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: false,
    });

    const entry = { proc, port, exited: false, error: null, stderr: '' };

    proc.stderr.on('data', (d) => {
      // Keep a bounded tail — enough for the libwebsockets banner + error.
      entry.stderr = (entry.stderr + d.toString()).slice(-2000);
    });

    proc.on('exit', (code, signal) => {
      entry.exited = true;
      entry.error = diagnoseExit(entry.stderr, code, signal);
      this.lastError.set(key, entry.error);
      this.processes.delete(key);
    });

    proc.on('error', (err) => {
      entry.exited = true;
      entry.error = `ttyd failed to launch: ${err.message}`;
      this.lastError.set(key, entry.error);
      console.error(`ttyd spawn error for ${key}:`, err.message);
      this.processes.delete(key);
    });

    this.processes.set(key, entry);
    return port;
  }

  // Resolve once ttyd is actually accepting connections on its port, or with
  // ok:false (and a human-readable reason) if it exits early or never listens.
  // This is the health check the /api/terminal route awaits before handing the
  // port back to the client.
  async ensureReady(session, index, timeoutMs = 4000) {
    const key = this._key(session, index);
    const entry = this.processes.get(key);
    if (!entry) {
      return { ok: false, error: this.lastError.get(key) || 'ttyd is not running' };
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (entry.exited) {
        return { ok: false, error: entry.error || 'ttyd exited before it was ready' };
      }
      if (await this._portOpen(entry.port)) {
        return { ok: true, port: entry.port };
      }
      await sleep(100);
    }
    return { ok: false, error: `ttyd did not start listening on port ${entry.port} within ${timeoutMs}ms` };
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

  kill(session, index) {
    const key = this._key(session, index);
    const entry = this.processes.get(key);
    if (entry) {
      entry.proc.kill();
      this.processes.delete(key);
    }
  }

  killAll() {
    for (const [key, entry] of this.processes) {
      entry.proc.kill();
    }
    this.processes.clear();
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
