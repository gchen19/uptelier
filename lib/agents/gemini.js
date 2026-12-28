'use strict';

// Gemini CLI (google-gemini/gemini-cli) for the chat view.
//
// Transcript: one JSON document per session, rewritten in place as the
// conversation grows (ChatRecordingService):
//   <home>/.gemini/tmp/<project>/chats/session-<date>-<id8>.json
//   { sessionId, projectHash, startTime, lastUpdated, kind, messages: [
//       { id, timestamp, type: 'user'|'info'|'error'|'warning', content },
//       { id, timestamp, type: 'gemini', content, toolCalls: [
//           { id, name, args, status, result, resultDisplay, displayName, description }],
//         thoughts, tokens, model } ] }
// Newer releases (after 0.31) write session-*.jsonl instead: a metadata line,
// then message records (a record re-written with the same id replaces it),
// plus {"$set"|"$patch": ...} metadata updates and {"$rewindTo": id}. Both
// are read into the same message list (the JSONL form from the upstream
// source, not verified against a live install).
// <home> is $GEMINI_CLI_HOME or the user's home. <project> is a short name
// from ~/.gemini/projects.json (0.31) or a hash of the cwd (older versions).
//
// Hooks: Gemini CLI has Claude-style hooks (SessionStart, SessionEnd,
// BeforeAgent ...) whose stdin JSON carries session_id and transcript_path,
// so the same scripts/hooks/session-notify.js records the window mapping.
// Hearthbay passes them per launch with GEMINI_CLI_SYSTEM_DEFAULTS_PATH: the
// lowest-precedence settings layer, and hook lists are concatenated across
// layers, so the user's own settings and hooks are untouched.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { toolPath, toolPlaces, clip, argSummary, argDetail, underRoots, newestFiles, RESULT_MAX, TEXT_MAX } = require('./common');

const MESSAGES_TAIL = 300; // a first load shows at most this many messages

function geminiHome(env = process.env) {
  return path.join(env.GEMINI_CLI_HOME || os.homedir(), '.gemini');
}

function validTranscriptPath(p, env = process.env) {
  const real = underRoots(p, [path.join(geminiHome(env), 'tmp')], '.json')
    || underRoots(p, [path.join(geminiHome(env), 'tmp')], '.jsonl');
  if (!real) return null;
  return path.basename(path.dirname(real)) === 'chats' && /^session-/.test(path.basename(real)) ? real : null;
}

function partsText(c) {
  if (typeof c === 'string') return c;
  if (!c) return '';
  if (!Array.isArray(c)) c = [c];
  return c.map((p) => (typeof p === 'string' ? p : (p && typeof p.text === 'string' && !p.thought ? p.text : '')))
    .filter(Boolean).join('');
}

function resultText(tc) {
  const d = tc.resultDisplay;
  if (typeof d === 'string') return d;
  if (d && typeof d === 'object') {
    if (typeof d.fileDiff === 'string') return d.fileDiff;
    if (typeof d.output === 'string') return d.output;
  }
  const r = Array.isArray(tc.result) ? tc.result : (tc.result ? [tc.result] : []);
  for (const p of r) {
    const resp = p && p.functionResponse && p.functionResponse.response;
    if (resp) {
      const o = resp.output != null ? resp.output : (resp.error != null ? resp.error : resp);
      return typeof o === 'string' ? o : JSON.stringify(o);
    }
  }
  return '';
}

const DONE = new Set(['success', 'error', 'cancelled']);

// Since 0.7x the first "user" message is Gemini's own: the date, the folder tree.
const CONTEXT = /^\s*<session_context>[\s\S]*?(?:<\/session_context>\s*|$)/;
const said = (m) => partsText(m.displayContent != null ? m.displayContent : m.content).replace(m.type === 'user' ? CONTEXT : '', '').trim();

// One message record -> events.
function normalizeMessage(m) {
  if (!m || typeof m !== 'object') return [];
  const id = m.id || '';
  const ts = m.timestamp || '';
  const text = said(m);
  switch (m.type) {
    case 'user':
      if (!text) return [];
      if (/^\/\w/.test(text)) return [{ k: 'cmd', id, ts, text: clip(text, 400).text }];
      return [{ k: 'user', id, ts, text: clip(text, TEXT_MAX).text }];
    case 'error':
    case 'warning':
      return text ? [{ k: 'note', id, ts, text: clip(text, RESULT_MAX).text }] : [];
    case 'gemini': {
      const evs = [];
      if (text) evs.push({ k: 'text', id, ts, mid: id, text: clip(text, TEXT_MAX).text });
      for (const tc of Array.isArray(m.toolCalls) ? m.toolCalls : []) {
        if (!tc || !tc.id) continue;
        evs.push({
          k: 'tool', id: tc.id, ts: tc.timestamp || ts, mid: id, name: tc.displayName || tc.name || 'tool',
          summary: argSummary(tc.args) || clip(String(tc.description || ''), 200).text, detail: argDetail(tc.args), path: toolPath(tc.args), near: toolPlaces(tc.args),
        });
        if (DONE.has(tc.status)) {
          const c = clip(resultText(tc), RESULT_MAX);
          evs.push({ k: 'result', id: tc.id + ':r', ts, for: tc.id, error: tc.status !== 'success', text: c.text, truncated: c.truncated });
        }
      }
      return evs;
    }
    default:
      return []; // info: update nags, tips
  }
}

// The last message is still being written while the model streams or a tool
// runs; it is held back until it settles (a later message follows it, or it
// has all its tool results and the file has been quiet for a moment).
function settled(m, isLast, mtimeMs, now) {
  if (!isLast || !m || m.type !== 'gemini') return true;
  const tools = Array.isArray(m.toolCalls) ? m.toolCalls : [];
  if (tools.some((t) => !DONE.has(t && t.status))) return false;
  return now - mtimeMs > 2500;
}

const cache = new Map(); // file -> { mtimeMs, size, doc }

// The JSONL session format -> the JSON document shape.
function parseJsonl(text) {
  const doc = { messages: [] };
  const at = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch (_) { continue; } // a partial last line
    if (!e || typeof e !== 'object') continue;
    if (typeof e.$rewindTo === 'string') {
      const i = at.get(e.$rewindTo);
      if (i !== undefined) {
        doc.messages.length = i + 1;
        for (const [k, v] of at) if (v > i) at.delete(k);
      }
      continue;
    }
    if (e.$set || e.$patch) { Object.assign(doc, e.$set || {}); continue; }
    if (typeof e.type === 'string' && typeof e.id === 'string') {
      if (at.has(e.id)) doc.messages[at.get(e.id)] = e;
      else { at.set(e.id, doc.messages.length); doc.messages.push(e); }
      continue;
    }
    if (e.sessionId) Object.assign(doc, e); // the metadata line
  }
  return doc;
}

function loadDoc(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const c = cache.get(file);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return { doc: c.doc, st };
  let doc;
  try { doc = file.endsWith('.jsonl') ? parseJsonl(fs.readFileSync(file, 'utf8')) : JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {
    return c ? { doc: c.doc, st } : null; // caught mid-rewrite: last good copy
  }
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, doc });
  if (cache.size > 16) cache.delete(cache.keys().next().value);
  return { doc, st };
}

// Offsets count messages, not bytes. -> same shape as the JSONL readers.
function readEvents(file, offset, now = Date.now()) {
  const d = loadDoc(file);
  if (!d || !d.doc || !Array.isArray(d.doc.messages)) {
    return { events: [], offset: 0, size: 0, truncatedHead: false, reset: false, missing: !d };
  }
  const msgs = d.doc.messages;
  let start = Number.isFinite(offset) ? offset : -1;
  let reset = false;
  let truncatedHead = false;
  if (start > msgs.length) { start = -1; reset = true; }
  if (start < 0) { start = Math.max(0, msgs.length - MESSAGES_TAIL); truncatedHead = start > 0; }
  const events = [];
  let end = start;
  for (let i = start; i < msgs.length; i++) {
    if (!settled(msgs[i], i === msgs.length - 1, d.st.mtimeMs, now)) break;
    for (const ev of normalizeMessage(msgs[i])) events.push(ev);
    end = i + 1;
  }
  return { events, offset: end, size: msgs.length, truncatedHead, reset, pending: end < msgs.length };
}

// Built-in slash commands (Gemini CLI 0.31, packages/cli/src/ui/commands).
const BUILTIN_COMMANDS = [
  ['about', 'Show version info'],
  ['agents', 'Manage agents'],
  ['auth', 'Change the auth method'],
  ['bug', 'Submit a bug report'],
  ['chat', 'Manage conversation history'],
  ['clear', 'Clear the screen and conversation history'],
  ['commands', 'Manage custom slash commands'],
  ['compress', 'Replace the context with a summary'],
  ['copy', 'Copy the last result to the clipboard'],
  ['directory', 'Manage workspace directories'],
  ['docs', 'Open the documentation'],
  ['editor', 'Set external editor preference'],
  ['extensions', 'Manage extensions'],
  ['help', 'Help for gemini-cli'],
  ['hooks', 'Manage hooks'],
  ['ide', 'Manage IDE integration'],
  ['init', 'Write a GEMINI.md for this project'],
  ['mcp', 'Manage MCP servers'],
  ['memory', 'Interact with memory'],
  ['model', 'Choose the model'],
  ['permissions', 'Folder trust and other permissions'],
  ['plan', 'Switch to plan mode'],
  ['policies', 'Manage policies'],
  ['privacy', 'Display the privacy notice'],
  ['quit', 'Exit the CLI'],
  ['restore', 'Restore a tool call checkpoint'],
  ['resume', 'Browse and resume saved conversations'],
  ['rewind', 'Jump back to an earlier message'],
  ['settings', 'View and edit settings'],
  ['setup-github', 'Set up GitHub Actions'],
  ['shells', 'Toggle background shells view'],
  ['shortcuts', 'Toggle the shortcuts panel'],
  ['skills', 'List, enable or disable skills'],
  ['stats', 'Session stats'],
  ['terminal-setup', 'Configure terminal keybindings'],
  ['theme', 'Change the theme'],
  ['tools', 'List available tools'],
  ['vim', 'Toggle vim mode'],
];

// Custom commands: <dir>/**/*.toml, named by relative path with ":" between
// directories (git/commit.toml -> /git:commit), description from the file.
function tomlCommands(dir) {
  const out = [];
  const walk = (d, prefix, lvl) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (e.isDirectory()) { if (lvl < 4) walk(path.join(d, e.name), prefix + e.name + ':', lvl + 1); continue; }
      if (!e.name.endsWith('.toml')) continue;
      const name = prefix + e.name.slice(0, -5);
      if (!/^[\w:.-]{1,100}$/.test(name)) continue;
      let desc = '';
      try {
        const m = /^\s*description\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/m.exec(fs.readFileSync(path.join(d, e.name), 'utf8').slice(0, 8192));
        if (m) desc = (m[1] != null ? m[1].replace(/\\(.)/g, '$1') : m[2]).slice(0, 160);
      } catch (_) { /* unreadable */ }
      out.push({ name, desc, kind: 'custom' });
    }
  };
  walk(dir, '', 1);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function commandList({ cwd } = {}, env = process.env) {
  const out = BUILTIN_COMMANDS.map(([name, desc]) => ({ name, desc, kind: 'builtin' }));
  const seen = new Set(out.map((c) => c.name));
  const dirs = [];
  if (cwd) dirs.push(path.join(cwd, '.gemini', 'commands'));
  dirs.push(path.join(geminiHome(env), 'commands'));
  for (const d of dirs) {
    for (const c of tomlCommands(d)) { if (!seen.has(c.name)) { seen.add(c.name); out.push(c); } }
  }
  return out;
}

// The project a session belongs to: .project_root beside its chats folder.
function sessionCwd(file) {
  try { return fs.readFileSync(path.join(path.dirname(file), '..', '.project_root'), 'utf8').trim(); } catch (_) { return ''; }
}

// Sessions recorded for `cwd`: chats dirs whose .project_root names it.
function discover({ cwd, since = 0 } = {}, env = process.env) {
  const tmp = path.join(geminiHome(env), 'tmp');
  let dirs;
  try { dirs = fs.readdirSync(tmp, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch (_) { return []; }
  const out = [];
  for (const e of dirs) {
    const dir = path.join(tmp, e.name);
    let root = '';
    try { root = fs.readFileSync(path.join(dir, '.project_root'), 'utf8').trim(); } catch (_) { /* older layout */ }
    if (cwd && root && path.resolve(root) !== path.resolve(cwd)) continue;
    if (cwd && !root) continue;
    for (const f of newestFiles(path.join(dir, 'chats'), /^session-.*\.jsonl?$/, { since, limit: 5 })) {
      const d = loadDoc(f.p);
      const msgs = (d && d.doc && d.doc.messages) || [];
      const first = msgs.find((m) => m && m.type === 'user' && said(m));
      out.push({ id: (d && d.doc && d.doc.sessionId) || path.basename(f.p), path: f.p, mtime: f.m, title: first ? said(first).slice(0, 120) : '' });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// Settings layered under the user's for one launch: the mapping hook, with
// any admin system-defaults file merged in (the env var replaces its path).
function launchSettings(hookCmd, env = process.env) {
  let base = {};
  const sys = process.platform === 'darwin' ? '/Library/Application Support/GeminiCli/system-defaults.json'
    : process.platform === 'win32' ? 'C:\\ProgramData\\gemini-cli\\system-defaults.json' : '/etc/gemini-cli/system-defaults.json';
  try { base = JSON.parse(fs.readFileSync(env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH_ORIG || sys, 'utf8')) || {}; } catch (_) { /* none */ }
  const entry = { hooks: [{ type: 'command', name: 'hearthbay-chat', command: hookCmd, timeout: 5000 }] };
  const hooks = { ...(base.hooks || {}) };
  for (const ev of ['SessionStart', 'BeforeAgent', 'SessionEnd']) hooks[ev] = [...(hooks[ev] || []), entry];
  return { ...base, hooks, hooksConfig: { notifications: false, ...(base.hooksConfig || {}) } };
}

module.exports = {
  id: 'gemini', counted: true, geminiHome, validTranscriptPath, normalizeMessage, readEvents, sessionCwd, commandList, discover,
  launchSettings, BUILTIN_COMMANDS, tomlCommands, parseJsonl,
};
