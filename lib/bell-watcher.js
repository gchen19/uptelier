const { spawn, execFile, execFileSync } = require('child_process');

const SENTINEL_WINDOW = '_bell-sentinel';

/**
 * For each monitored tmux session, creates a grouped "sentinel" session
 * with a hidden window. A control-mode client stays attached to the
 * sentinel session, parked on that hidden window. This ensures
 * window_bell_flag is set for all real windows when bells fire
 * (tmux only flags non-current windows).
 */
class BellWatcher {
  constructor(sessions) {
    this.sessions = sessions;
    this.procs = new Map(); // session -> { tail, tmux }
    this.timers = new Map(); // session -> retry timeout
    this.stopped = false;
  }

  _sentinelSession(session) {
    return `${session}-bell-sentinel`;
  }

  start() {
    for (const session of this.sessions) {
      this._attach(session);
    }
  }

  _retry(session, ms) {
    if (this.stopped) return;
    clearTimeout(this.timers.get(session));
    this.timers.set(session, setTimeout(() => this._attach(session), ms));
  }

  _attach(session) {
    if (this.stopped) return;
    const sentinel = this._sentinelSession(session);

    execFile('tmux', ['has-session', '-t', session], (err) => {
      if (err || this.stopped) return;

      // On macOS, terminal emulators (Terminal.app, iTerm) are typically attached
      // to tmux sessions, which provides bell flag tracking automatically.
      // The sentinel is only needed on headless Linux where sessions have no
      // persistent GUI terminal client.
      if (process.platform === 'darwin') {
        console.log(`bell-watcher: macOS detected, skipping sentinel for ${session}`);
        return;
      }

      // Bell flags are shared tmux state, so one sentinel client serves every
      // hearthbay instance. If another instance (test run, staging copy) is
      // already attached, defer to it — killing its sentinel starts a war
      // where each side's exit handler re-creates the sentinel and kills the
      // other's client, every 5s, forever. Re-check later in case it dies.
      let attached = false;
      try {
        attached = execFileSync('tmux', ['list-clients', '-t', sentinel],
          { encoding: 'utf8' }).trim().length > 0;
      } catch { /* sentinel session doesn't exist */ }
      if (attached) {
        console.log(`bell-watcher: sentinel for ${session} already attached (another instance); deferring`);
        this._retry(session, 60000);
        return;
      }

      try { execFileSync('tmux', ['kill-session', '-t', sentinel]); } catch {}

      try {
        // Create grouped session sharing windows with the original
        execFileSync('tmux', ['new-session', '-d', '-t', session, '-s', sentinel]);
        // Windows are shared across the session group and can outlive
        // kill-session, so reuse a leftover sentinel window rather than
        // piling up a new one per attach.
        const existing = execFileSync('tmux', [
          'list-windows', '-t', sentinel, '-F', '#{window_index}\t#{window_name}',
        ], { encoding: 'utf8' }).trim().split('\n')
          .map((l) => l.split('\t'))
          .find(([, name]) => name === SENTINEL_WINDOW);
        // Create a sentinel window and get its index via -P
        const winInfo = existing ? existing[0] : execFileSync('tmux', [
          'new-window', '-d', '-t', sentinel, '-n', SENTINEL_WINDOW, '-P', '-F', '#{window_index}',
          'sleep infinity',
        ], { encoding: 'utf8' }).trim();
        // Park the sentinel session on that window by index
        execFileSync('tmux', ['select-window', '-t', `${sentinel}:${winInfo}`]);
      } catch (e) {
        console.error(`bell-watcher: setup failed for ${session}:`, e.message);
        this._retry(session, 60000);
        return;
      }

      const tail = spawn('tail', ['-f', '/dev/null'], { stdio: ['ignore', 'pipe', 'ignore'] });
      const tmux = spawn('tmux', ['-C', 'attach-session', '-t', sentinel, '-r'], {
        stdio: [tail.stdout, 'ignore', 'ignore'],
      });

      tmux.on('exit', () => {
        tail.kill();
        this.procs.delete(session);
        this._retry(session, 5000);
      });

      tmux.on('error', (err) => {
        console.error(`bell-watcher: error for ${session}:`, err.message);
        tail.kill();
      });

      this.procs.set(session, { tail, tmux });
      console.log(`bell-watcher: sentinel active for ${session}`);
    });
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const [session, { tail, tmux }] of this.procs) {
      tmux.kill();
      tail.kill();
      try { execFileSync('tmux', ['kill-session', '-t', this._sentinelSession(session)]); } catch {}
    }
    this.procs.clear();
  }
}

module.exports = { BellWatcher, SENTINEL_WINDOW };
