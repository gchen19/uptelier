'use strict';

// OpenAI Codex CLI (openai/codex) for the chat view. NOT verified against a
// live install (none here); written from the public source (codex-rs).
//
// Transcript ("rollout"): append-only JSONL at
//   $CODEX_HOME (default ~/.codex) /sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl
// one { timestamp, type, payload } per line:
//   session_meta   payload { id, cwd, cli_version, ... }       (first line)
//   response_item  payload = a Responses API item:
//                    { type:'message', role:'user'|'assistant'|'developer', content:[{type:'input_text'|'output_text', text}] }
//                    { type:'function_call', name, arguments (JSON string), call_id }
//                    { type:'function_call_output', call_id, output (string | { content, success }) }
//                    { type:'custom_tool_call', name, input, call_id }, { type:'custom_tool_call_output', call_id, output }
//                    { type:'local_shell_call', call_id, action: { command: [...] } }, { type:'reasoning', ... }
//   event_msg      payload { type:'user_message', message } (what was typed),
//                          { type:'agent_message', message }, token_count, ...
//   turn_context, compacted, token_usage_record, world_state, ...
// Cold rollouts get compressed to .jsonl.zst in the background; a live
// session's file is plain JSONL, and only those are read.
// User turns come from event_msg user_message (response_item user messages
// carry injected <environment_context> / instructions); assistant text and
// tools from response_item.
//
// Window mapping: Codex has no session-start hook (`notify` fires only when a
// turn completes, and overriding it would replace the user's own), so a
// launch records { pending, cwd, since } and the rollout is found by
// discovery: the newest session for that cwd that started after the launch.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { toolPath, toolPlaces, clip, argSummary, argDetail, parseArgs, readJsonl, underRoots, newestFiles, RESULT_MAX, TEXT_MAX } = require('./common');

function codexHome(env = process.env) {
  return env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function validTranscriptPath(p, env = process.env) {
  const real = underRoots(p, [path.join(codexHome(env), 'sessions')], '.jsonl');
  return real && /^rollout-/.test(path.basename(real)) ? real : null;
}

function contentText(c) {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n');
}

function outputText(o) {
  if (typeof o === 'string') {
    // exec output is often JSON: { output, metadata: { exit_code } }
    try { const j = JSON.parse(o); if (j && typeof j.output === 'string') return { text: j.output, error: !!(j.metadata && j.metadata.exit_code) }; } catch (_) { /* plain */ }
    return { text: o, error: false };
  }
  if (o && typeof o === 'object') {
    const t = typeof o.content === 'string' ? o.content : contentText(o.content);
    return { text: t, error: o.success === false };
  }
  return { text: '', error: false };
}

function normalizeEntry(e) {
  if (!e || typeof e !== 'object' || !e.payload || typeof e.payload !== 'object') return [];
  const p = e.payload;
  const ts = e.timestamp || '';
  const id = `${ts}:${p.type}:${p.call_id || ''}`;
  if (e.type === 'event_msg') {
    if (p.type === 'user_message' && typeof p.message === 'string' && p.message.trim()) {
      const t = p.message.trim();
      if (/^\/\w/.test(t)) return [{ k: 'cmd', id, ts, text: clip(t, 400).text }];
      return [{ k: 'user', id, ts, text: clip(t, TEXT_MAX).text }];
    }
    if (p.type === 'turn_aborted') return [{ k: 'note', id, ts, text: 'Interrupted' }];
    return [];
  }
  if (e.type === 'turn_context') return typeof p.cwd === 'string' && p.cwd ? [{ k: 'cwd', cwd: p.cwd }] : [];
  if (e.type === 'compacted') return [{ k: 'note', id, ts, text: 'Conversation compacted' }];
  if (e.type !== 'response_item') return [];
  switch (p.type) {
    case 'message': {
      if (p.role !== 'assistant') return [];
      const t = contentText(p.content).trim();
      return t ? [{ k: 'text', id: p.id || id, ts, mid: p.id || id, text: clip(t, TEXT_MAX).text }] : [];
    }
    case 'function_call':
    case 'custom_tool_call': {
      const args = p.type === 'function_call' ? parseArgs(p.arguments) : { input: p.input };
      return [{ k: 'tool', id: p.call_id || id, ts, mid: id, name: p.name || 'tool', summary: argSummary(args), detail: argDetail(args), path: toolPath(args), near: toolPlaces(args) }];
    }
    case 'local_shell_call': {
      const args = { command: (p.action && p.action.command) || [] };
      return [{ k: 'tool', id: p.call_id || id, ts, mid: id, name: 'shell', summary: argSummary(args), detail: argDetail(args), near: toolPlaces({ ...args, workdir: p.action && (p.action.working_directory || p.action.workdir) }) }];
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const o = outputText(p.output);
      const c = clip(o.text, RESULT_MAX);
      return [{ k: 'result', id, ts, for: p.call_id || '', error: o.error, text: c.text, truncated: c.truncated }];
    }
    default:
      return [];
  }
}

const PREFILTER = /"type":\s*"(event_msg|response_item|compacted|turn_context)"/;
function readEvents(file, offset) {
  return readJsonl(file, offset, normalizeEntry, PREFILTER);
}

// Built-in slash commands (codex-rs/tui/src/slash_command.rs, Dec 2026 HEAD).
const BUILTIN_COMMANDS = [
  ['model', 'Choose the model and reasoning effort'],
  ['permissions', 'Choose what Codex is allowed to do'],
  ['review', 'Review current changes and find issues'],
  ['new', 'Start a new chat'],
  ['clear', 'Clear the terminal and start a new chat'],
  ['resume', 'Resume a saved chat'],
  ['fork', 'Fork the current chat'],
  ['compact', 'Summarize the conversation to free context'],
  ['init', 'Create an AGENTS.md file'],
  ['status', 'Session configuration and token usage'],
  ['diff', 'Show the git diff'],
  ['mention', 'Mention a file'],
  ['skills', 'Use skills'],
  ['hooks', 'View and manage lifecycle hooks'],
  ['mcp', 'MCP tools'],
  ['plan', 'Switch to Plan mode'],
  ['agents', 'Agent command center'],
  ['side', 'Start a side conversation'],
  ['copy', 'Copy the last response'],
  ['export', 'Export the conversation as markdown'],
  ['rename', 'Rename the thread'],
  ['cd', 'Change directory'],
  ['usage', 'Show usage'],
  ['theme', 'Change the theme'],
  ['statusline', 'Configure the status line'],
  ['vim', 'Toggle vim mode'],
  ['experimental', 'Experimental features'],
  ['ps', 'Background processes'],
  ['stop', 'Stop background processes'],
  ['rollout', 'Show the transcript file path'],
  ['logout', 'Log out'],
  ['quit', 'Exit Codex'],
];

// Custom prompts: $CODEX_HOME/prompts/*.md, invoked as /prompts:<name>
// (older releases; current ones replaced them with $skills -- none found
// then, and the list is just the built-ins).
function promptCommands(env = process.env) {
  const dir = path.join(codexHome(env), 'prompts');
  let names;
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch (_) { return []; }
  return names.sort().map((f) => {
    const name = `prompts:${f.slice(0, -3)}`;
    let desc = '';
    try {
      const head = fs.readFileSync(path.join(dir, f), 'utf8').slice(0, 4096);
      const fm = /^---\n([\s\S]*?)\n---/.exec(head);
      const m = fm && /^description:\s*(.+)$/m.exec(fm[1]);
      if (m) desc = m[1].trim().replace(/^["']|["']$/g, '').slice(0, 160);
    } catch (_) { /* unreadable */ }
    return { name, desc, kind: 'custom' };
  }).filter((c) => /^[\w:.-]{1,100}$/.test(c.name));
}

function commandList(_map, env = process.env) {
  return BUILTIN_COMMANDS.map(([name, desc]) => ({ name, desc, kind: 'builtin' })).concat(promptCommands(env));
}

function sessionMeta(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const lines = buf.toString('utf8', 0, n).split('\n');
    const meta = JSON.parse(lines[0]);
    let title = '';
    for (const l of lines.slice(1)) {
      if (!/"user_message"/.test(l)) continue;
      try { const e = JSON.parse(l); if (e.payload && e.payload.type === 'user_message') { title = String(e.payload.message || '').slice(0, 120); break; } } catch (_) { /* partial */ }
    }
    return meta && meta.type === 'session_meta' ? { ...meta.payload, title } : null;
  } catch (_) { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

const sessionCwd = (file) => (sessionMeta(file) || {}).cwd || '';

function discover({ cwd, since = 0, startedAfter = 0 } = {}, env = process.env) {
  const out = [];
  for (const f of newestFiles(path.join(codexHome(env), 'sessions'), /^rollout-.*\.jsonl$/, { depth: 4, since, limit: 20 })) {
    const meta = sessionMeta(f.p);
    if (!meta) continue;
    if (cwd && path.resolve(meta.cwd || '/nonexistent') !== path.resolve(cwd)) continue;
    if (startedAfter && !(Date.parse(meta.timestamp || '') >= startedAfter)) continue;
    out.push({ id: meta.id || path.basename(f.p), path: f.p, mtime: f.m, title: meta.title || '' });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

module.exports = {
  id: 'codex', codexHome, validTranscriptPath, normalizeEntry, readEvents, sessionCwd, commandList, discover, promptCommands, BUILTIN_COMMANDS,
};
