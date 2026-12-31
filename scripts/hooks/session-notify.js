#!/usr/bin/env node
// Claude Code hook for the chat view's transcript mode (#144 phase 2).
//
// Records which Claude session (and so which transcript JSONL) is running in
// which Uptelier window, so the chat view can render real message bubbles
// from the transcript instead of scraping a TUI that repaints.
//
// Wired to SessionStart (fires on startup, resume, /clear and compact -- every
// time the transcript file can change), UserPromptSubmit (covers a session
// that started before the hook was installed) and SessionEnd (removes the
// record, so a window whose agent exited stops showing its transcript).
// Stop, StopFailure and PermissionRequest feed the window's status instead:
// the reply's last text, why a turn failed, and what a permission is for.
// Gemini CLI runs it too (`--agent gemini`, SessionStart / BeforeAgent /
// SessionEnd): its hook input has the same fields. Uptelier passes it per launch
// with `claude --settings <file>` (lib/claude-transcript.js), so the user's own
// ~/.claude/settings.json is never touched.
//
// It writes a small JSON file rather than POSTing to the server: no port to
// know, and no conflict with UPTELIER_REQUIRE_TS_USER, which rejects any
// request lacking the tailscale identity header (localhost included).
//
// Contract: silent and harmless. It prints NOTHING (SessionStart stdout is
// injected into Claude's context), never blocks, and always exits 0.
// Window identity: UPTEL_WINDOW ("session:index", upteld) or TMUX_PANE
// ("%12", tmux). Outside both it does nothing.

const fs = require('fs');
const path = require('path');
const { adoptEnv, stateHome } = require('../../lib/old-names');
const { questionIn } = require('../../lib/reply-question');

adoptEnv(); // a terminal opened by a daemon from before the new names

function dir() {
  return process.env.UPTELIER_AGENT_SESSIONS_DIR
    || path.join(stateHome(), 'agent-sessions');
}

// Filename for a window key: upteld "claude-hub:3" in namespace "dev" ->
// "hearthd~dev~claude-hub~3" (window indices repeat across namespaces, so the
// namespace is part of the key; "~" can't occur in any of the three parts);
// without a namespace the older "hearthd_claude-hub_3". tmux "%12" ->
// "tmux_12". Mirrors windowKeyFiles() in lib/claude-transcript.js.
function keyFile(env) {
  const hw = env.UPTEL_WINDOW || '';
  const m = /^([A-Za-z0-9_.-]{1,64}):(\d{1,5})$/.exec(hw);
  const ns = /^[A-Za-z0-9_.-]{1,64}$/.test(env.UPTELD_NS || '') ? env.UPTELD_NS : '';
  if (m && ns) return `hearthd~${ns}~${m[1]}~${m[2]}.json`;
  if (m) return `hearthd_${m[1]}_${m[2]}.json`;
  const pane = env.TMUX_PANE || '';
  const p = /^%(\d{1,6})$/.exec(pane);
  if (p) return `tmux_${p[1]}.json`;
  return null;
}

// `--agent <id>`: which agent runs the hook (Gemini CLI uses it too: its hook
// input has the same session_id / transcript_path). Absent = Claude.
function agentArg(argv) {
  const i = argv.indexOf('--agent');
  const a = i >= 0 ? argv[i + 1] : '';
  return /^[a-z][a-z0-9-]{0,20}$/.test(a || '') ? a : '';
}

// One line of plain text, bounded.
function brief(v, max) {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

// The status record for a hook event, or null when the event isn't one.
//   Stop              -> { event: 'stop', message, question }  the reply's last
//                        text (its start), and what it asks the user, if it does
//   StopFailure       -> { event: 'fail', error, message }
//   PermissionRequest -> { event: 'permission', tool, summary }
function statusRecord(data) {
  const ev = data && data.hook_event_name;
  if (ev === 'Stop') {
    const question = questionIn(data.last_assistant_message);
    return { event: 'stop', message: brief(data.last_assistant_message, 300), ...(question ? { question } : {}) };
  }
  if (ev === 'StopFailure') {
    return { event: 'fail', error: brief(data.error, 60), message: brief(data.last_assistant_message, 300) };
  }
  if (ev === 'PermissionRequest') {
    // Claude's own question and plan dialogs come through here too. They
    // are a choice, not leave to run something: the screen says which.
    if (data.tool_name === 'AskUserQuestion' || data.tool_name === 'ExitPlanMode') return { event: 'question' };
    const ti = data.tool_input && typeof data.tool_input === 'object' ? data.tool_input : {};
    const summary = ti.command || ti.file_path || ti.path || ti.url || ti.pattern || ti.query || ti.description || '';
    return { event: 'permission', tool: brief(data.tool_name, 60), summary: brief(summary, 200) };
  }
  return null;
}

function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; if (raw.length > 1 << 20) process.exit(0); });
  process.stdin.on('end', () => {
    try {
      const file = keyFile(process.env);
      if (!file) return;
      const data = JSON.parse(raw || '{}');
      const sid = typeof data.session_id === 'string' ? data.session_id : '';
      const tp = typeof data.transcript_path === 'string' ? data.transcript_path : '';
      if (!sid || !tp) return;
      const d = dir();
      const out = path.join(d, file);
      // What the turn is doing, for the window's status (lib/window-status.js):
      // a small record of its own, never the transcript mapping. Observing
      // only: nothing is printed, so no permission is granted or denied and
      // no stop is blocked.
      const st = statusRecord(data);
      if (st) {
        const sd = path.join(d, 'status');
        fs.mkdirSync(sd, { recursive: true, mode: 0o700 });
        const sout = path.join(sd, file);
        const stmp = `${sout}.${process.pid}.tmp`;
        fs.writeFileSync(stmp, JSON.stringify({ ...st, session_id: sid, ts: Date.now() }), { mode: 0o600 });
        fs.renameSync(stmp, sout);
        return;
      }
      if (data.hook_event_name === 'SessionEnd') {
        try { fs.unlinkSync(path.join(d, 'status', file)); } catch (_) { /* none */ }
        // The agent exited (or /clear, which starts a new session right
        // after): forget the window's transcript so the chat view stops
        // showing it -- unless another session has taken the window since.
        try {
          const cur = JSON.parse(fs.readFileSync(out, 'utf8'));
          if (cur && cur.session_id === sid) fs.unlinkSync(out);
        } catch (_) { /* nothing recorded */ }
        return;
      }
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      const agent = agentArg(process.argv.slice(2));
      const tmp = `${out}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        ...(agent ? { agent } : {}),
        session_id: sid,
        transcript_path: tp,
        cwd: typeof data.cwd === 'string' ? data.cwd : '',
        event: data.hook_event_name || '',
        source: data.source || '',
        ts: Date.now(),
      }), { mode: 0o600 });
      fs.renameSync(tmp, out); // atomic: the server never reads half a file
    } catch (_) {
      /* best effort */
    }
  });
  process.stdin.on('error', () => process.exit(0));
}

if (require.main === module) main();
module.exports = { keyFile, agentArg, statusRecord };
