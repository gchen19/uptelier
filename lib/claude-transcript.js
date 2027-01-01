'use strict';

// Claude Code transcripts for the chat view (#144 phase 2).
//
// A Claude window's conversation is recorded by Claude Code itself as JSONL
// (~/.claude/projects/<project>/<session-id>.jsonl). That is the right source
// for message bubbles: a full-screen TUI repaints its screen, so scraping it
// can't recover structure (prompt vs reply vs tool call) or history.
//
// Which transcript belongs to which window is reported by a SessionStart /
// UserPromptSubmit hook (scripts/hooks/session-notify.js) as a small JSON file
// per window. Uptelier installs that hook per launch via `claude --settings`
// (claudeLaunchArgs) so the user's own settings are never modified.
//
// The client polls GET /api/chat/:session/:index?offset=N and gets the events
// recorded since byte N, normalized to a small, display-oriented shape:
//   { k:'user',   id, ts, text }                  a prompt
//   { k:'cmd',    id, ts, text }                  a slash command ("/clear")
//   { k:'note',   id, ts, text }                  command output, compaction
//   { k:'text',   id, ts, mid, text }             assistant text (markdown)
//   { k:'tool',   id, ts, mid, name, summary, detail }  a tool call
//   { k:'result', id, ts, for, error, text, truncated } a tool's result
//   { k:'queue',  id, ts, op, text? }             what waits for the turn to end
//                                                 or for its next step (queueEvent)
//   { k:'end',    id, ts }                        the turn is over

const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const { stateHome } = require('./state-home');
const { readJsonl, TAIL_BYTES } = require('./jsonl-tail');

const RESULT_MAX = 4000;     // chars of a tool result sent to the phone
const DETAIL_MAX = 4000;     // chars of a tool call's input detail
const SUMMARY_MAX = 200;     // chars of the one-line tool summary
const TEXT_MAX = 200000;     // a single prompt/reply (sanity cap)

function sessionsDir(env = process.env) {
  return env.UPTELIER_AGENT_SESSIONS_DIR || path.join(stateHome(), 'agent-sessions');
}

// Transcripts must live under Claude's projects dir. The mapping file is
// written by a hook, i.e. by any process running as this user, so the path in
// it is checked before reading: the route must never become a way to read
// arbitrary files.
function projectsDirs(env = process.env) {
  const dirs = [path.join(os.homedir(), '.claude', 'projects')];
  if (env.CLAUDE_CONFIG_DIR) dirs.push(path.join(env.CLAUDE_CONFIG_DIR, 'projects'));
  return dirs;
}

function validTranscriptPath(p, env = process.env) {
  if (typeof p !== 'string' || !p.endsWith('.jsonl') || !path.isAbsolute(p)) return null;
  const roots = [];
  for (const d of projectsDirs(env)) {
    try { roots.push(fs.realpathSync(d)); } catch (_) { /* not there */ }
  }
  const under = (real) => roots.some((rd) => real.startsWith(rd + path.sep));
  let real;
  try {
    real = fs.realpathSync(p);
  } catch (_) {
    // Claude Code creates the file on the first message, and the project
    // directory with the first session in that cwd; a fresh window has a
    // mapping before either. Check what exists. Re-checked on every poll, so
    // the real file is verified (symlinks resolved) once it appears.
    const dir = path.dirname(p);
    try {
      real = path.join(fs.realpathSync(dir), path.basename(p));
    } catch (__) {
      const name = path.basename(dir);
      if (!name || name === '.' || name === '..') return null;
      let parent;
      try { parent = fs.realpathSync(path.dirname(dir)); } catch (___) { return null; }
      if (!roots.includes(parent)) return null; // only a missing project dir, directly in projects
      return path.join(parent, name, path.basename(p));
    }
  }
  return under(real) ? real : null;
}

// Mapping file names, mirroring scripts/hooks/session-notify.js keyFile().
// Records of every server share one directory and upteld window indices
// repeat across namespaces, so an upteld key carries the namespace: a test
// server's "claude-hub:0" must never read or clear the real one's. The older
// un-namespaced name is honoured only in the default namespace.
const NAME = /^[A-Za-z0-9_.-]{1,64}$/;
function windowKeyFiles(session, index, paneId, ns) {
  const out = [];
  if (NAME.test(session) && /^\d{1,5}$/.test(String(index))) {
    const n = ns && NAME.test(ns) ? ns : 'default';
    out.push(`upteld~${n}~${session}~${index}.json`);
    if (n === 'default') out.push(`upteld_${session}_${index}.json`);
  }
  const p = /^%(\d{1,6})$/.exec(paneId || '');
  if (p) out.push(`tmux_${p[1]}.json`);
  return out;
}

// -> { sessionId, path, ts } or null.
function readMapping(files, env = process.env) {
  const d = sessionsDir(env);
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')); } catch (_) { continue; }
    const real = validTranscriptPath(j.transcript_path, env);
    if (!real || typeof j.session_id !== 'string') continue;
    return { sessionId: j.session_id, path: real, ts: j.ts || 0 };
  }
  return null;
}

function forgetMapping(files, env = process.env) {
  const d = sessionsDir(env);
  for (const f of files) { try { fs.unlinkSync(path.join(d, f)); } catch (_) {} }
}

// Settings that install the hook for one Claude launch, passed with
// `claude --settings <file>`. Settings from --settings are layered over the
// user's own, and hooks from all sources run, so nothing global changes.
function hookSettings(nodeBin = process.execPath) {
  const hook = path.join(__dirname, '..', 'scripts', 'hooks', 'session-notify.js');
  const cmd = `${JSON.stringify(nodeBin)} ${JSON.stringify(hook)}`;
  const entry = [{ hooks: [{ type: 'command', command: cmd, timeout: 5 }] }];
  return {
    hooks: {
      SessionStart: entry, UserPromptSubmit: entry, SessionEnd: entry,
      // Window status (lib/window-status.js).
      Stop: entry, StopFailure: entry, PermissionRequest: entry,
    },
  };
}

// Write the settings file (at server start) and return its path, or null.
// A file, not inline JSON: PowerShell 5.1 mangles embedded double quotes in
// arguments to native programs.
// Next to the default sessions dir (~/.uptelier); inside a custom one, so a
// second server (another UPTELIER_AGENT_SESSIONS_DIR) never rewrites the
// file the first one's windows were launched with.
function settingsDir(env = process.env) {
  return env.UPTELIER_AGENT_SESSIONS_DIR ? sessionsDir(env) : path.dirname(sessionsDir(env));
}

function writeHookSettings(env = process.env, nodeBin = process.execPath) {
  const file = path.join(settingsDir(env), 'claude-chat-settings.json');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(hookSettings(nodeBin), null, 2), { mode: 0o600 });
    return file;
  } catch (_) {
    return null;
  }
}

// Launch line for a Claude window: adds `--settings "<file>"` (the hook), and
// on POSIX shells starts it with `command claude` so a user's shell function
// named claude is bypassed. Such wrappers are common (bashrc.example ships
// one): outside tmux they open a tmux window and attach to it, and an upteld
// pane is "outside tmux", so the agent would bounce out of the window it was
// launched in. Inside tmux those wrappers run `command claude` themselves, so
// this changes nothing there. Not on Windows: PowerShell has no `command`
// (profile.example.ps1 checks UPTEL_WINDOW instead). The line is typed into
// the window's shell; double quotes work in POSIX shells and PowerShell alike,
// and a settings path containing one is left out.
function claudeLaunchCommand(cmd, settingsFile, platform = process.platform) {
  if (!/^claude(\s|$)/.test(cmd || '')) return cmd;
  let out = cmd;
  if (settingsFile && !settingsFile.includes('"')) out = out.replace(/^claude/, `claude --settings "${settingsFile}"`);
  if (platform !== 'win32') out = `command ${out}`;
  return out;
}

// --- normalization ---------------------------------------------------------

function clip(s, max) {
  if (typeof s !== 'string') return { text: '', truncated: false };
  return s.length > max ? { text: s.slice(0, max), truncated: true } : { text: s, truncated: false };
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => {
    if (!b || typeof b !== 'object') return '';
    if (b.type === 'text') return b.text || '';
    if (b.type === 'image') return '[image]';
    return '';
  }).filter(Boolean).join('\n');
}

const TAG = (name) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`);

// One-line summary of a tool call: the argument a person would want to see.
// The file a tool call is about, for a link on its chip (#144): Read, Write,
// Edit, NotebookEdit ... (file_path / notebook_path / path / filename).
function toolPath(input) {
  const i = input && typeof input === 'object' ? input : {};
  const p = [i.file_path, i.notebook_path, i.absolute_path, i.filePath, i.path, i.filename, i.file].find((v) => typeof v === 'string' && v.trim());
  return p && p.length <= 1024 && !/[\r\n]/.test(p) ? p.trim() : '';
}

// Where a tool call was at work: the file or folder it names, and the folders
// and files in its shell command. A reply after `cd hw/cad && openscad -o
// exports/a.stl` says "exports/a.stl", and only the command tells where that
// is. -> paths as written, those after a `cd` with its folder in front; a few
// at most. They are hints (lib/file-refs.js looks whether anything is there).
const PLACES_MAX = 8;
function toolPlaces(input) {
  const i = input && typeof input === 'object' ? input : {};
  const out = [];
  const add = (p) => {
    if (typeof p === 'string' && p && p.length <= 400 && !/[\0-\x1f]/.test(p) && !out.includes(p) && out.length < PLACES_MAX) out.push(p);
  };
  const own = i.workdir || i.dir_path || i.cwd || '';
  add(toolPath(i));
  add(own);
  let cmd = i.command || i.cmd || '';
  if (Array.isArray(cmd)) cmd = cmd.length > 2 && /^-l?c$/.test(cmd[1]) ? cmd[2] : cmd.join(' ');
  if (typeof cmd === 'string' && cmd) commandPlaces(cmd.slice(0, 4000), typeof own === 'string' ? own : '').forEach(add);
  // Codex: a patch names its files.
  const patch = typeof i.input === 'string' ? i.input : typeof i.patch === 'string' ? i.patch : '';
  for (const m of patch.slice(0, 20000).matchAll(/^\*\*\* (?:Add|Update) File: (.{1,400})$/gm)) add(m[1].trim());
  return out;
}
const ABS = /^(?:[\\/~]|[A-Za-z]:[\\/])/;
function commandPlaces(cmd, own) {
  // Words, quoted ones whole, and the signs that end a command.
  const words = cmd.match(/"[^"\n]*"|'[^'\n]*'|&&|\|\||[;|&()\n]|[^\s"';|&()]+/g) || [];
  const out = [];
  let at = own;
  let cd = false;
  const under = (p) => (at && !ABS.test(p) ? `${at.replace(/[\\/]+$/, '')}/${p}` : p);
  for (const w of words) {
    if (/^(?:&&|\|\||[;|&()\n])$/.test(w)) { cd = false; continue; }
    if (/^(?:cd|pushd|chdir|sl|Set-Location)$/i.test(w)) { cd = true; continue; }
    if (/^["']/.test(w) && w.length > 200) continue; // a program or a text, not a name
    const p = w.replace(/^["']|["']$/g, '').replace(/^-{1,2}[\w-]+=/, '');
    if (!p || p.startsWith('-') || p.startsWith('/d') && p.length === 2) continue;
    if (cd) { at = under(p); out.unshift(at); cd = false; continue; }
    if (/:\/\/|[*?$`{}<>=]/.test(p) || !/[\\/]/.test(p)) continue;
    out.push(under(p));
  }
  return out;
}

function toolSummary(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const pick = i.command || i.file_path || i.path || i.pattern || i.url || i.query
    || i.description || i.prompt || i.skill || '';
  let s = typeof pick === 'string' ? pick : '';
  if (!s) {
    const first = Object.values(i).find((v) => typeof v === 'string');
    s = first || '';
  }
  s = s.replace(/\s+/g, ' ').trim();
  return clip(s, SUMMARY_MAX).text;
}

function toolDetail(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  let s;
  if (name === 'Bash' && typeof i.command === 'string') s = i.command;
  else if ((name === 'Edit' || name === 'MultiEdit') && typeof i.old_string === 'string') {
    s = `${i.file_path || ''}\n--- old\n${i.old_string}\n+++ new\n${i.new_string || ''}`;
  } else if (name === 'Write' && typeof i.content === 'string') s = `${i.file_path || ''}\n${i.content}`;
  else { try { s = JSON.stringify(i, null, 2); } catch (_) { s = ''; } }
  return clip(s, DETAIL_MAX).text;
}

// The questions Claude asks with buttons, whole: on a phone the screen has only
// part of a long one at a time (public/claude-chat.js fullMenu).
function toolAsks(name, input) {
  if (name !== 'AskUserQuestion' || !input || !Array.isArray(input.questions)) return {};
  const str = (s, max) => (typeof s === 'string' ? s.slice(0, max) : '');
  const asks = input.questions.slice(0, 8).filter((q) => q && typeof q === 'object' && Array.isArray(q.options)).map((q) => ({
    question: str(q.question, 6000),
    multi: !!q.multiSelect,
    options: q.options.slice(0, 20).map((o) => ({ label: str(o && o.label, 500), desc: str(o && o.description, 2000) })),
  }));
  return asks.length ? { asks } : {};
}

// What Claude Code tells Claude in the user's place -- a background task is
// done, a report came in -- is not something the user said.
// -> a line about it ('' = nothing to say), or null: the user's own words.
function ownNote(e, text) {
  const kind = e.origin && e.origin.kind;
  if (kind === 'human') return null;
  const task = /^\s*<task-notification>[\s\S]*<\/task-notification>/.test(text);
  if (!task && kind !== 'task-notification' && e.promptSource !== 'system') return null;
  const said = [...text.matchAll(/<summary>([\s\S]*?)<\/summary>/g)].map((m) => m[1]);
  // (Without a summary: the text, no tags.)
  const line = (said.length ? said.join(' \u00b7 ') : text.replace(/<([\w-]+)>[^<]*<\/\1>/g, ' ').replace(/<\/?[\w-]+[^>]*>/g, ' '))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 199)}\u2026` : line;
}

// Sent while Claude works, a message waits in a queue, which is recorded as it
// changes. -> op:
//   add    text waits now (no text: something that isn't the user's, or that
//          can't be shown, does)
//   next   the first one is taken out to be run; which one it is isn't said
//   drop   one that isn't the user's is gone
//   clear  all went back into the input box, to be edited
// A message Claude read between two steps ("absorbed_mid_turn") says nothing
// here: it follows at once as itself (queuedCommand).
function queueEvent(e) {
  const ts = e.timestamp || '';
  const text = typeof e.content === 'string' ? e.content.trim() : '';
  const own = !!text && !/^<[a-z][\w-]*[\s>]/.test(text);
  // It has no id of its own, and two requests at once can bring it twice.
  const id = ts && `${ts}:${e.operation}:${crypto.createHash('sha256').update(text).digest('hex').slice(0, 8)}`;
  switch (e.operation) {
    case 'enqueue': return [{ k: 'queue', id, ts, op: 'add', ...(own ? { text: clip(text, TEXT_MAX).text } : {}) }];
    case 'dequeue': return [{ k: 'queue', id, ts, op: 'next' }];
    case 'popAll': return [{ k: 'queue', id, ts, op: 'clear' }];
    case 'remove': return own ? [] : [{ k: 'queue', id, ts, op: 'drop' }];
    default: return [];
  }
}

// A message Claude read in the middle of a turn. It is recorded as an
// attachment to that turn, and nowhere as a prompt.
function queuedCommand(e) {
  const a = e.attachment || {};
  if (a.type !== 'queued_command' || a.isMeta || e.isSidechain) return [];
  const kind = a.origin && a.origin.kind;
  let text = textOf(a.prompt);
  if (kind ? kind !== 'human' : /^\s*<[a-z][\w-]*[\s>]/.test(text)) return [];
  if (a.commandMode && a.commandMode !== 'prompt' && a.commandMode !== 'bash') return [];
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!text) return [];
  const base = { id: e.uuid || '', ts: e.timestamp || '' };
  return [a.commandMode === 'bash' ? { k: 'cmd', ...base, text: `! ${text}` } : { k: 'user', ...base, text: clip(text, TEXT_MAX).text }];
}

// A slash command, or what it printed, from its tags. -> events, or null: it is
// neither.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;:?]*[A-Za-z]/g;
function commandEvents(text, id, ts) {
  const cmd = TAG('command-name').exec(text);
  if (cmd) {
    const args = (TAG('command-args').exec(text) || [])[1] || '';
    return [{ k: 'cmd', id, ts, text: `${cmd[1].trim()} ${args.trim()}`.trim() }];
  }
  const out = TAG('local-command-stdout').exec(text);
  if (!out) return null;
  const t = out[1].replace(ANSI, '').replace(/^\s*\n|\s+$/g, '');
  return t.trim() ? [{ k: 'note', id, ts, text: clip(t, RESULT_MAX).text }] : [];
}

// One JSONL entry -> zero or more events.
function normalizeEntry(e) {
  if (!e || typeof e !== 'object') return [];
  if (e.type === 'queue-operation') return queueEvent(e);
  if (e.type === 'attachment') return queuedCommand(e);
  if (e.type !== 'user' && e.type !== 'assistant' && e.type !== 'system') return [];
  if (e.isSidechain) return []; // subagent internals
  const ts = e.timestamp || '';
  const id = e.uuid || '';

  if (e.type === 'system') {
    if (e.subtype === 'compact_boundary') return [{ k: 'note', id, ts, text: 'Conversation compacted' }];
    if (e.subtype === 'turn_duration') return [{ k: 'end', id, ts }];
    if (e.subtype === 'local_command' && !e.isMeta && typeof e.content === 'string') return commandEvents(e.content, id, ts) || [];
    return [];
  }

  const m = e.message || {};
  const content = m.content;

  if (e.type === 'user') {
    if (e.isMeta) return [];
    if (Array.isArray(content) && content.some((b) => b && b.type === 'tool_result')) {
      return content.filter((b) => b && b.type === 'tool_result').map((b, n) => {
        const c = clip(textOf(b.content), RESULT_MAX);
        return { k: 'result', id: `${id}:${n}`, ts, for: b.tool_use_id || '', error: !!b.is_error, text: c.text, truncated: c.truncated };
      });
    }
    if (e.isCompactSummary) return []; // for Claude; the note says it happened
    let text = textOf(content);
    if (!text) return [];
    const own = ownNote(e, text);
    if (own !== null) return own ? [{ k: 'note', id, ts, text: own }] : [];
    // (Stop, or Esc: Claude writes this down in the user's place.)
    if (/^\[Request interrupted by user[^\]]*\]$/.test(text.trim())) return [{ k: 'note', id, ts, text: 'Interrupted' }, { k: 'end', id, ts }];
    const run = commandEvents(text, id, ts);
    if (run) return run;
    const bash = TAG('bash-input').exec(text);
    if (bash) return [{ k: 'cmd', id, ts, text: `! ${bash[1].trim()}` }];
    if (/^<(bash-stdout|bash-stderr|local-command-caveat)>/.test(text.trim())) return [];
    text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    if (!text) return [];
    return [{ k: 'user', id, ts, text: clip(text, TEXT_MAX).text }];
  }

  // assistant: Claude Code writes one content block per line.
  const mid = m.id || id;
  // Where Claude was then: its shell keeps the folder of the last `cd`.
  const cwd = typeof e.cwd === 'string' && e.cwd.length <= 1024 ? { cwd: e.cwd } : {};
  const blocks = Array.isArray(content) ? content : (typeof content === 'string' ? [{ type: 'text', text: content }] : []);
  const evs = [];
  blocks.forEach((b, n) => {
    if (!b || typeof b !== 'object') return;
    const bid = blocks.length > 1 ? `${id}:${n}` : id;
    if (b.type === 'text' && b.text && b.text.trim()) {
      evs.push({ k: 'text', id: bid, ts, mid, ...cwd, text: clip(b.text, TEXT_MAX).text });
    } else if (b.type === 'tool_use') {
      evs.push({ k: 'tool', id: b.id || bid, ts, mid, name: b.name || 'tool', summary: toolSummary(b.name, b.input), detail: toolDetail(b.name, b.input), path: toolPath(b.input), near: toolPlaces(b.input), ...toolAsks(b.name, b.input), ...cwd });
    }
  });
  return evs;
}

// Events recorded in `file` since byte `offset` (negative: the tail). See
// lib/jsonl-tail.js. The pre-filter skips bookkeeping entries (api-request
// blobs, file snapshots...) without parsing them: nested content types are
// never user/assistant/system, and string values have their quotes escaped.
// (queued_command is the type inside an attachment.)
function readEvents(file, offset) {
  return readJsonl(file, offset, normalizeEntry, /"type":\s*"(user|assistant|system|queue-operation|queued_command)"/);
}

// ---- Slash commands (#144) -------------------------------------------------
// On a phone Claude's "/" menu is unusable as drawn: at ~38 columns every name
// is cut to the same "/anthropic-sk…", and only a few rows show. The full list
// comes from the transcript instead: Claude Code records the skills it offers
// (plugin and user commands included) as "skill_listing" attachments, the
// first one complete, later ones additions. Built-in commands aren't listed
// there, so they come from the table below; one Claude no longer has just
// answers "Unknown command".
const BUILTIN_COMMANDS = [
  ['add-dir', 'Add a working directory'],
  ['agents', 'Manage agent configurations'],
  ['btw', 'Ask a side question without interrupting'],
  ['bug', 'Report a bug'],
  ['cd', 'Move this session to a new working directory'],
  ['chrome', 'Claude in Chrome settings'],
  ['clear', 'Clear the conversation and start fresh'],
  ['color', 'Set the prompt bar color'],
  ['compact', 'Summarize the conversation to free context'],
  ['config', 'Open settings'],
  ['context', 'Show context usage'],
  ['copy', 'Copy the last response to the clipboard'],
  ['cost', 'Show token usage and cost'],
  ['desktop', 'Continue in the desktop app'],
  ['doctor', 'Check the installation'],
  ['effort', 'Set reasoning effort'],
  ['exit', 'Exit Claude Code'],
  ['export', 'Export the conversation'],
  ['fast', 'Toggle fast mode'],
  ['feedback', 'Send feedback'],
  ['help', 'Show help and commands'],
  ['hooks', 'Manage hooks'],
  ['ide', 'Connect to an IDE'],
  ['init', 'Write a CLAUDE.md for this project'],
  ['install-github-app', 'Set up the GitHub app'],
  ['login', 'Sign in'],
  ['logout', 'Sign out'],
  ['mcp', 'Manage MCP servers'],
  ['memory', 'Edit memory files'],
  ['mobile', 'Continue on mobile'],
  ['model', 'Choose the model'],
  ['output-style', 'Set the output style'],
  ['permissions', 'Manage tool permissions'],
  ['plan', 'Enter plan mode'],
  ['plugin', 'Manage plugins'],
  ['pr-comments', 'Show pull request comments'],
  ['privacy-settings', 'Privacy settings'],
  ['release-notes', 'Show release notes'],
  ['remote-control', 'Continue this session from another device'],
  ['resume', 'Resume an earlier conversation'],
  ['review', 'Review a pull request'],
  ['rewind', 'Go back to an earlier point in the conversation'],
  ['sandbox', 'Configure sandboxing'],
  ['stats', 'Show usage stats'],
  ['status', 'Show status: version, model, account'],
  ['statusline', 'Set up the status line'],
  ['tasks', 'Show background tasks'],
  ['terminal-setup', 'Set up terminal key bindings'],
  ['theme', 'Change the theme'],
  ['todos', 'Show the todo list'],
  ['upgrade', 'Upgrade your plan'],
  ['usage', 'Show plan usage limits'],
  ['vim', 'Toggle vim editing mode'],
];

const listingCache = new Map(); // transcript path -> { offset, map: Map(name -> desc), busy }
const LISTING_RE = /"type":\s*"skill_listing"/;
const LISTING_MARK = Buffer.from('"skill_listing"');

function descFromListing(content, name) {
  const line = String(content || '').split('\n').find((l) => l.startsWith(`- ${name}: `));
  if (!line) return '';
  const d = line.slice(name.length + 4).trim();
  const cut = d.search(/(?<=[.!?])\s/);
  return (cut > 0 ? d.slice(0, cut) : d).slice(0, 160);
}

// The skills a transcript's listings name: { name: desc }, read
// incrementally (a transcript only grows; a shrink means it was replaced).
// Transcripts reach hundreds of MB: read off the event loop, and only the
// lines that hold a listing are ever decoded.
async function transcriptSkills(file) {
  let size;
  try { size = (await fs.promises.stat(file)).size; } catch (_) { return null; }
  let c = listingCache.get(file);
  if (!c || size < c.offset) {
    c = { offset: 0, map: new Map(), busy: null };
    listingCache.set(file, c);
    if (listingCache.size > 32) listingCache.delete(listingCache.keys().next().value);
  }
  if (size > c.offset && !c.busy) c.busy = scanListings(file, c).catch(() => {}).finally(() => { c.busy = null; });
  if (c.busy) await c.busy;
  return c.map;
}

async function scanListings(file, c) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let head = []; // the start of a line whose end hasn't been read yet
    for (let pos = c.offset; ;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) return;
      pos += bytesRead;
      const last = buf.lastIndexOf(10, bytesRead - 1);
      if (last < 0) { head.push(Buffer.from(buf.subarray(0, bytesRead))); continue; }
      takeListings(head.length ? Buffer.concat([...head, buf.subarray(0, last)]) : buf.subarray(0, last), c.map);
      head = last + 1 < bytesRead ? [Buffer.from(buf.subarray(last + 1, bytesRead))] : [];
      c.offset = pos - (bytesRead - last - 1);
    }
  } finally { await fh.close(); }
}

function takeListings(buf, map) {
  for (let at = buf.indexOf(LISTING_MARK); at >= 0;) {
    const from = buf.lastIndexOf(10, at) + 1;
    let to = buf.indexOf(10, at);
    if (to < 0) to = buf.length;
    at = buf.indexOf(LISTING_MARK, to);
    const line = buf.toString('utf8', from, to);
    if (!LISTING_RE.test(line)) continue;
    let a;
    try { a = JSON.parse(line).attachment; } catch (_) { continue; }
    if (!a || !Array.isArray(a.names)) continue;
    for (const name of a.names) {
      if (typeof name !== 'string' || !/^[\w:.-]{1,100}$/.test(name)) continue;
      map.set(name, descFromListing(a.content, name) || map.get(name) || '');
    }
  }
}

// Commands for a Claude window: built-ins, then the skills from its
// transcript or, for a session that hasn't written one yet, from the newest
// other transcript of the same project that has a listing.
async function commandList(transcriptPath) {
  let skills = await transcriptSkills(transcriptPath);
  if (!skills || skills.size === 0) {
    const dir = path.dirname(transcriptPath);
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
        .map((f) => { const p = path.join(dir, f); try { return { p, m: fs.statSync(p).mtimeMs }; } catch (_) { return null; } })
        .filter(Boolean).sort((a, b) => b.m - a.m).slice(0, 6);
    } catch (_) { /* no project dir yet */ }
    for (const f of files) {
      if (f.p === transcriptPath) continue;
      const m = await transcriptSkills(f.p);
      if (m && m.size) { skills = m; break; }
    }
  }
  const out = BUILTIN_COMMANDS.map(([name, desc]) => ({ name, desc, kind: 'builtin' }));
  const seen = new Set(out.map((c) => c.name));
  for (const [name, desc] of (skills || new Map())) {
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, desc, kind: 'skill' });
  }
  return out;
}

module.exports = {
  toolPath, toolPlaces, sessionsDir, settingsDir, projectsDirs, validTranscriptPath, windowKeyFiles, readMapping, forgetMapping,
  hookSettings, writeHookSettings, claudeLaunchCommand, normalizeEntry, readEvents, toolSummary,
  commandList, BUILTIN_COMMANDS, TAIL_BYTES,
};
