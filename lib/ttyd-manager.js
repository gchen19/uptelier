const { spawn } = require('child_process');

class TtydManager {
  constructor({ ttydPath, portRangeStart = 7690, fontSize = 28, customIndex = '' }) {
    this.ttydPath = ttydPath;
    this.portRangeStart = portRangeStart;
    this.fontSize = fontSize;
    this.customIndex = customIndex;
    this.processes = new Map(); // key: "session:index" -> { proc, port }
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
    ];
    if (this.customIndex) {
      args.push('-I', this.customIndex);
    }
    args.push('tmux', 'attach-session', '-t', `${session}:${index}`);
    const proc = spawn(this.ttydPath, args, {
      stdio: 'ignore',
      detached: false,
    });

    proc.on('exit', () => {
      this.processes.delete(key);
    });

    proc.on('error', (err) => {
      console.error(`ttyd spawn error for ${key}:`, err.message);
      this.processes.delete(key);
    });

    this.processes.set(key, { proc, port });
    return port;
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
