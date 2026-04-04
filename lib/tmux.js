const { execFile } = require('child_process');

const FORMAT = '#{window_index}|#{window_name}|#{window_flags}|#{pane_current_path}|#{window_activity}';

function listWindowsForSession(session) {
  return new Promise((resolve) => {
    execFile('tmux', ['list-windows', '-t', session, '-F', FORMAT], (err, stdout) => {
      if (err) {
        resolve([]); // Session doesn't exist or tmux not running
        return;
      }
      const windows = stdout.trim().split('\n').filter(Boolean).map((line) => {
        const [index, name, flags, path, activity] = line.split('|');
        return {
          session,
          index: parseInt(index, 10),
          name,
          hasBell: flags.includes('!'),
          path,
          lastActivity: parseInt(activity, 10) || 0,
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
