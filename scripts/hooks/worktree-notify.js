#!/usr/bin/env node
// Claude Code hook (Tier 3 of uptelier's worktree file-browser feature).
//
// Wire it to PostToolUse on EnterWorktree/ExitWorktree (and optionally
// SessionStart). It tells the local uptelier server which git worktree this
// agent's tmux pane is working in, so the file browser can label that worktree
// "this agent" the instant it switches — more precise than the server's
// best-effort /proc polling. See file-browser.md → "Worktree roots".
//
// Best-effort and silent by contract: it reads the hook JSON from stdin, never
// blocks, never fails the tool call (always exits 0), and does nothing useful
// outside tmux. Pure Node, no dependencies (no jq).
//
// Config: UPTELIER_URL (default http://127.0.0.1:7682).

const http = require('http');
const path = require('path');

require('../../lib/old-names').adoptEnv();

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; if (raw.length > 1 << 20) process.exit(0); });
process.stdin.on('end', () => {
  let data = {};
  try { data = JSON.parse(raw || '{}'); } catch (_) { /* malformed → send nothing useful */ }

  const pane = process.env.TMUX_PANE || '';
  if (!/^%\d+$/.test(pane)) process.exit(0); // not in a tmux pane → nothing to attribute

  const tool = data.tool_name || '';
  const event = data.hook_event_name || tool || '';
  const projectDir = process.env.CLAUDE_PROJECT_DIR || data.cwd || process.cwd();

  // On exit, clear the override (cwd:''). Otherwise resolve the worktree path:
  // EnterWorktree returns it as tool_response (string) or echoes tool_input.path;
  // for SessionStart / anything else, fall back to the payload's cwd.
  let cwd = '';
  if (tool !== 'ExitWorktree') {
    let wt = (typeof data.tool_response === 'string' && data.tool_response)
      || (data.tool_input && typeof data.tool_input.path === 'string' && data.tool_input.path)
      || data.cwd || '';
    if (wt) cwd = path.isAbsolute(wt) ? wt : path.resolve(projectDir, wt);
  }

  post({ pane, cwd, event });
});

function post(payload) {
  let url;
  try { url = new URL((process.env.UPTELIER_URL || 'http://127.0.0.1:7682') + '/api/agent-cwd'); }
  catch (_) { process.exit(0); }
  const body = JSON.stringify(payload);
  const req = http.request({
    hostname: url.hostname,
    port: url.port || 80,
    path: url.pathname,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    timeout: 1500,
  }, (res) => { res.resume(); res.on('end', () => process.exit(0)); });
  req.on('error', () => process.exit(0));
  req.on('timeout', () => { req.destroy(); process.exit(0); });
  req.write(body);
  req.end();
}
