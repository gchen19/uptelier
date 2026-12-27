'use strict';

// GitHub Copilot CLI (github/copilot-cli) for the chat view.
//
// Transcript: <state>/session-state/<session-id>/events.jsonl, append-only,
// one event per line: { type, data, id, timestamp, parentId }, where <state>
// is $XDG_STATE_HOME or ~/.copilot. Types seen (0.0.420/421):
//   session.start            data.sessionId, data.context.cwd
//   user.message             data.content (what was typed), transformedContent
//   assistant.message        data.content (markdown), data.toolRequests[]
//                              { toolCallId, name, arguments }
//   tool.execution_start     data.toolCallId, toolName, arguments
//   tool.execution_complete  data.toolCallId, success, result.content | error.message
//   abort, session.error, session.compaction_complete, assistant.turn_*, subagent.*
// workspace.yaml next to it holds id, cwd, summary.
//
// Window mapping: no hook is needed. `copilot --resume <uuid>` starts a NEW
// session with that id when none exists, so Hearthbay picks the id at launch
// and knows the transcript path up front.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { startOf, split } = require('../../public/agent-start');
const { toolPath, toolPlaces, clip, argSummary, argDetail, readJsonl, underRoots, newestFiles, RESULT_MAX, TEXT_MAX } = require('./common');

function stateDir(env = process.env) {
  return env.XDG_STATE_HOME ? path.join(env.XDG_STATE_HOME, '.copilot') : path.join(os.homedir(), '.copilot');
}
function sessionStateDirs(env = process.env) {
  const dirs = [path.join(os.homedir(), '.copilot', 'session-state')];
  if (env.XDG_STATE_HOME) dirs.push(path.join(env.XDG_STATE_HOME, '.copilot', 'session-state'));
  return dirs;
}

function validTranscriptPath(p, env = process.env) {
  const real = underRoots(p, sessionStateDirs(env), '.jsonl');
  return real && path.basename(real) === 'events.jsonl' ? real : null;
}

function transcriptFor(sessionId, env = process.env) {
  return path.join(stateDir(env), 'session-state', sessionId, 'events.jsonl');
}

const HIDDEN_TOOLS = new Set(['report_intent']); // status-line updates, not work

function normalizeEntry(e) {
  if (!e || typeof e !== 'object' || !e.data || typeof e.data !== 'object') return [];
  const d = e.data;
  const id = e.id || '';
  const ts = e.timestamp || '';
  switch (e.type) {
    case 'user.message': {
      const t = typeof d.content === 'string' ? d.content.trim() : '';
      if (!t) return [];
      if (/^\/\w/.test(t)) return [{ k: 'cmd', id, ts, text: clip(t, 400).text }];
      return [{ k: 'user', id, ts, text: clip(t, TEXT_MAX).text }];
    }
    case 'assistant.message': {
      const evs = [];
      const mid = d.messageId || id;
      const t = typeof d.content === 'string' ? d.content.trim() : '';
      if (t) evs.push({ k: 'text', id, ts, mid, text: clip(t, TEXT_MAX).text });
      for (const r of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
        if (!r || !r.toolCallId || HIDDEN_TOOLS.has(r.name)) continue;
        evs.push({ k: 'tool', id: r.toolCallId, ts, mid, name: r.name || 'tool', summary: argSummary(r.arguments), detail: argDetail(r.arguments), path: toolPath(r.arguments), near: toolPlaces(r.arguments) });
      }
      return evs;
    }
    case 'tool.execution_complete': {
      if (!d.toolCallId) return [];
      const r = d.result && typeof d.result === 'object' ? d.result : {};
      const txt = d.success === false ? ((d.error && d.error.message) || r.content || '') : (r.content || r.detailedContent || '');
      const c = clip(typeof txt === 'string' ? txt : JSON.stringify(txt), RESULT_MAX);
      return [{ k: 'result', id, ts, for: d.toolCallId, error: d.success === false, text: c.text, truncated: c.truncated }];
    }
    case 'abort':
      return [{ k: 'note', id, ts, text: 'Interrupted' }];
    case 'session.compaction_complete':
      return [{ k: 'note', id, ts, text: 'Conversation compacted' }];
    case 'session.error':
      return [{ k: 'note', id, ts, text: clip(String(d.message || 'Error'), RESULT_MAX).text }];
    default:
      return [];
  }
}

const PREFILTER = /"type":\s*"(user\.message|assistant\.message|tool\.execution_complete|abort|session\.(error|compaction_complete))"/;
function readEvents(file, offset) {
  return readJsonl(file, offset, normalizeEntry, PREFILTER);
}

// Built-in slash commands (`copilot help commands`, 0.0.421).
const BUILTIN_COMMANDS = [
  ['add-dir', 'Allow file access to another directory'],
  ['agent', 'Browse and select agents'],
  ['allow-all', 'Enable all permissions'],
  ['changelog', 'Show the changelog'],
  ['clear', 'Clear the conversation history'],
  ['compact', 'Summarize the conversation to free context'],
  ['context', 'Show context window usage'],
  ['cwd', 'Change or show the working directory'],
  ['delegate', 'Send this session to Copilot coding agent'],
  ['diff', 'Review changes in the current directory'],
  ['exit', 'Exit the CLI'],
  ['experimental', 'Experimental features'],
  ['feedback', 'Send feedback'],
  ['fleet', 'Parallel subagent execution'],
  ['help', 'Help for interactive commands'],
  ['ide', 'Connect to an IDE workspace'],
  ['init', 'Initialize Copilot instructions'],
  ['instructions', 'View and toggle instruction files'],
  ['list-dirs', 'Show allowed directories'],
  ['login', 'Log in'],
  ['logout', 'Log out'],
  ['lsp', 'Language server configuration'],
  ['mcp', 'Manage MCP servers'],
  ['model', 'Choose the model'],
  ['plan', 'Plan before coding'],
  ['plugin', 'Manage plugins'],
  ['rename', 'Rename the session'],
  ['research', 'Deep research'],
  ['reset-allowed-tools', 'Reset the allowed tools'],
  ['resume', 'Switch to another session'],
  ['review', 'Run the code review agent'],
  ['session', 'Session info'],
  ['share', 'Share the session'],
  ['skills', 'Manage skills'],
  ['streamer-mode', 'Hide model names and quota'],
  ['tasks', 'Background tasks'],
  ['terminal-setup', 'Set up multiline input'],
  ['theme', 'Terminal theme'],
  ['update', 'Update the CLI'],
  ['usage', 'Session usage metrics'],
  ['user', 'Manage GitHub users'],
];

function commandList() {
  return BUILTIN_COMMANDS.map(([name, desc]) => ({ name, desc, kind: 'builtin' }));
}

function workspaceCwd(dir) {
  try {
    const m = /^cwd:\s*(.+)$/m.exec(fs.readFileSync(path.join(dir, 'workspace.yaml'), 'utf8'));
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
  } catch (_) { return ''; }
}
const sessionCwd = (file) => workspaceCwd(path.dirname(file));
function workspaceSummary(dir) {
  try {
    const m = /^summary:\s*(.+)$/m.exec(fs.readFileSync(path.join(dir, 'workspace.yaml'), 'utf8'));
    return m ? m[1].trim().replace(/^["']|["']$/g, '').slice(0, 120) : '';
  } catch (_) { return ''; }
}

function discover({ cwd, since = 0 } = {}, env = process.env) {
  const out = [];
  for (const root of sessionStateDirs(env)) {
    for (const f of newestFiles(root, /^events\.jsonl$/, { depth: 2, since, limit: 30 })) {
      const dir = path.dirname(f.p);
      if (cwd && path.resolve(workspaceCwd(dir) || '/nonexistent') !== path.resolve(cwd)) continue;
      out.push({ id: path.basename(dir), path: f.p, mtime: f.m, title: workspaceSummary(dir) });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// `copilot ...` -> `copilot --resume <new uuid> ...`, unless the command
// already picks a session. -> { cmd, sessionId|null }
function withSessionId(cmd, uuid = crypto.randomUUID()) {
  const args = split(cmd).slice(1);
  if (/^(?:once|pick|continue)$/.test(startOf('copilot', args)) || args.some((a) => /^--session-id\b/.test(a))) return { cmd, sessionId: null };
  return { cmd: cmd.replace(/^(\S*copilot)/, `$1 --resume ${uuid}`), sessionId: uuid };
}

module.exports = {
  id: 'copilot', validTranscriptPath, transcriptFor, normalizeEntry, readEvents, sessionCwd, commandList, discover,
  withSessionId, BUILTIN_COMMANDS,
};
