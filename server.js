const express = require('express');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { listWindows } = require('./lib/tmux');
const TtydManager = require('./lib/ttyd-manager');

// Load .env file if present (simple key=value parser, no dependency)
const fs = require('fs');
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (!process.env[key]) process.env[key] = val;
    }
  }
}

// Config from env with defaults
const PORT = parseInt(process.env.CLAUDE_DASH_PORT || '7682', 10);
const TTYD_PATH = process.env.TTYD_PATH || findBinary('ttyd');
const SESSIONS = (process.env.TMUX_SESSIONS || 'claude-hub,claude-yolo-hub').split(',').map((s) => s.trim());
const TTYD_PORT_START = parseInt(process.env.TTYD_PORT_RANGE_START || '7690', 10);
const TTYD_FONT_SIZE = parseInt(process.env.TTYD_FONT_SIZE || '14', 10);
const TTYD_CUSTOM_INDEX = process.env.TTYD_CUSTOM_INDEX
  ? path.resolve(__dirname, process.env.TTYD_CUSTOM_INDEX)
  : '';

function findBinary(name) {
  try {
    return execFileSync('which', [name], { encoding: 'utf8' }).trim();
  } catch {
    console.error(`Could not find ${name} in PATH`);
    process.exit(1);
  }
}

const manager = new TtydManager({
  ttydPath: TTYD_PATH,
  portRangeStart: TTYD_PORT_START,
  fontSize: TTYD_FONT_SIZE,
  customIndex: TTYD_CUSTOM_INDEX,
});

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

// Validate session name against configured sessions
function validateSession(session) {
  return SESSIONS.includes(session);
}

// Validate window index is a non-negative integer
function validateIndex(index) {
  const n = parseInt(index, 10);
  return !isNaN(n) && n >= 0 && String(n) === String(index);
}

app.get('/api/windows', async (req, res) => {
  const windows = await listWindows(SESSIONS);
  res.json(windows);
});

app.post('/api/terminal/:session/:index', (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  const port = manager.spawn(session, parseInt(index, 10));
  res.json({ port });
});

app.delete('/api/terminal/:session/:index', (req, res) => {
  const { session, index } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  manager.kill(session, parseInt(index, 10));
  res.json({ ok: true });
});

const ALLOWED_ACTIONS = {
  'scroll-up': (target) => {
    // Enter copy mode and page up
    execFile('tmux', ['copy-mode', '-t', target]);
    setTimeout(() => execFile('tmux', ['send-keys', '-t', target, 'PageUp']), 50);
  },
  'scroll-down': (target) => {
    execFile('tmux', ['send-keys', '-t', target, 'PageDown']);
  },
  'scroll-exit': (target) => {
    execFile('tmux', ['send-keys', '-t', target, 'q']);
  },
};

app.post('/api/action/:session/:index/:action', (req, res) => {
  const { session, index, action } = req.params;
  if (!validateSession(session)) {
    return res.status(400).json({ error: 'Invalid session' });
  }
  if (!validateIndex(index)) {
    return res.status(400).json({ error: 'Invalid index' });
  }
  const handler = ALLOWED_ACTIONS[action];
  if (!handler) {
    return res.status(400).json({ error: 'Invalid action' });
  }
  handler(`${session}:${index}`);
  res.json({ ok: true });
});

const server = app.listen(PORT, () => {
  console.log(`claude-dash running on http://localhost:${PORT}`);
  console.log(`Monitoring sessions: ${SESSIONS.join(', ')}`);
  console.log(`ttyd: ${TTYD_PATH}`);
});

function shutdown() {
  console.log('Shutting down, cleaning up ttyd processes...');
  manager.killAll();
  server.close();
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
