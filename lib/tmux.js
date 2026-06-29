const { execFile } = require('child_process');

const FORMAT = '#{window_index}|#{window_name}|#{window_bell_flag}|#{pane_current_path}|#{window_activity}';

// A window counts as "running" when it produced output within this many ms.
// An active agent (Claude's working spinner re-renders its elapsed-time line
// roughly once a second) keeps window_activity fresh on every tick; an idle
// prompt emits nothing, so its activity freezes. The client polls every 3s, so
// 6s spans two polls — enough that a working agent never flickers to idle
// between frames, while a stopped one clears within ~2 polls. window_activity
// is server-clock based, so this must be computed server-side (a client clock
// skew would otherwise misjudge it).
const RUNNING_THRESHOLD_MS = 6000;

function listWindowsForSession(session) {
  return new Promise((resolve) => {
    execFile('tmux', ['list-windows', '-t', session, '-F', FORMAT], (err, stdout) => {
      if (err) {
        resolve([]); // Session doesn't exist or tmux not running
        return;
      }
      const now = Date.now();
      const windows = stdout.trim().split('\n').filter(Boolean).map((line) => {
        const [index, name, bellFlag, path, activity] = line.split('|');
        const lastActivity = parseInt(activity, 10) || 0;
        return {
          session,
          index: parseInt(index, 10),
          name,
          hasBell: bellFlag === '1',
          // Recent output → an agent (or shell) is actively working. See
          // RUNNING_THRESHOLD_MS above for why this is computed server-side.
          isRunning: lastActivity > 0 && (now - lastActivity * 1000) < RUNNING_THRESHOLD_MS,
          path,
          lastActivity,
        };
      });
      resolve(windows);
    });
  });
}

async function listWindows(sessions) {
  const results = await Promise.all(sessions.map(listWindowsForSession));
  return results.flat();
}

module.exports = { listWindows };
