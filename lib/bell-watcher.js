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
  }

  _sentinelSession(session) {
    return `${session}-bell-sentinel`;
  }

  start() {
    for (const session of this.sessions) {
      this._attach(session);
    }
  }

  _attach(session) {
    const sentinel = this._sentinelSession(session);

    execFile('tmux', ['has-session', '-t', session], (err) => {
      if (err) return;

      // On macOS, terminal emulators (Terminal.app, iTerm) are typically attached
      // to tmux sessions, which provides bell flag tracking automatically.
      // The sentinel is only needed on headless Linux where sessions have no
      // persistent GUI terminal client.
      if (process.platform === 'darwin') {
        console.log(`bell-watcher: macOS detected, skipping sentinel for ${session}`);
        return;
      }

      try { execFileSync('tmux', ['kill-session', '-t', sentinel]); } catch {}

      try {
        // Create grouped session sharing windows with the original
        execFileSync('tmux', ['new-session', '-d', '-t', session, '-s', sentinel]);
        // Create a sentinel window and get its index via -P
        const winInfo = execFileSync('tmux', [
          'new-window', '-d', '-t', sentinel, '-n', SENTINEL_WINDOW, '-P', '-F', '#{window_index}',
          'sleep infinity',
        ], { encoding: 'utf8' }).trim();
        // Park the sentinel session on that window by index
        execFileSync('tmux', ['select-window', '-t', `${sentinel}:${winInfo}`]);
      } catch (e) {
        console.error(`bell-watcher: setup failed for ${session}:`, e.message);
        return;
      }

      const tail = spawn('tail', ['-f', '/dev/null'], { stdio: ['ignore', 'pipe', 'ignore'] });
      const tmux = spawn('tmux', ['-C', 'attach-session', '-t', sentinel, '-r'], {
        stdio: [tail.stdout, 'ignore', 'ignore'],
      });

      tmux.on('exit', () => {
        tail.kill();
        this.procs.delete(session);
        setTimeout(() => this._attach(session), 5000);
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
    for (const [session, { tail, tmux }] of this.procs) {
      tmux.kill();
      tail.kill();
      try { execFileSync('tmux', ['kill-session', '-t', this._sentinelSession(session)]); } catch {}
    }
    this.procs.clear();
  }
}

module.exports = { BellWatcher, SENTINEL_WINDOW };
