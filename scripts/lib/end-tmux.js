'use strict';

// End the tmux server a test has started: the one in its own TMUX_TMPDIR, by the
// name of its socket. A bare `tmux kill-server` is not that. Where TMUX_TMPDIR
// doesn't exist (any more), tmux silently takes /tmp instead, which is where the
// real one of whoever runs the tests is, with all their terminals.
const path = require('path');
const { spawnSync } = require('child_process');

function endTmux(env) {
  if (!env || !env.TMUX_TMPDIR) throw new Error('endTmux: only a tmux server in a TMUX_TMPDIR of its own');
  if (process.platform === 'win32') return;
  spawnSync('tmux', ['-S', path.join(env.TMUX_TMPDIR, `tmux-${process.getuid()}`, 'default'), 'kill-server'], { env, stdio: 'ignore', timeout: 10000 });
}

module.exports = { endTmux };
