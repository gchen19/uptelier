'use strict';

// Antigravity CLI (`agy`, Google's successor to Gemini CLI) for the chat view.
// Checked against 1.6.4.
//
// Transcript: append-only JSONL, one step per line, at
//   ~/.gemini/antigravity-cli/brain/<conversation id>/.system_generated/logs/transcript.jsonl
//   { step_index, source, type, status, created_at, content, ... }
//   USER_INPUT        content: <USER_REQUEST>what was typed</USER_REQUEST>, then
//                     metadata of agy's own in further tags
//   PLANNER_RESPONSE  the model: content (markdown), tool_calls [{ name, args }],
//                     each argument a JSON string of its value
//   GENERIC (and others from the model)  what a tool gave back; status DONE,
//                     ERROR or CANCELED; exit_code for commands
//   SYSTEM_MESSAGE    for the model, not for the user
// A result doesn't name its call. The steps after a response are its calls'
// results, in their order, so a call is known by the step its result will be.
//
// Window mapping: agy takes no id for a new conversation, and its hooks are
// installed for all projects or one, never for one launch. But a running agy
// keeps the file of its conversation open (conversations/<id>.db), and on Linux
// anybody may look: running(). That stays right after /clear and /resume.
// Elsewhere a launch records { pending, cwd, since }, and the conversation is
// found as Codex's is: the newest one for that folder that started after the
// launch. Which folder one belongs to is in conversation_summaries.db.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const { split } = require('../../public/agent-start');
const { readDb } = require('./sqlite');
const { toolPath, toolPlaces, clip, argSummary, argDetail, readJsonl, underRoots, RESULT_MAX, TEXT_MAX } = require('./common');

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// HEARTHBAY_AGY_DIR: for the tests; agy itself has no such setting.
function dataDir(env = process.env) {
  return env.HEARTHBAY_AGY_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli');
}
const brain = (env) => path.join(dataDir(env), 'brain');
const LOG = path.join('.system_generated', 'logs', 'transcript.jsonl');
const transcriptFor = (id, env = process.env) => path.join(brain(env), id, LOG);
const idOf = (file) => path.basename(path.resolve(file, '..', '..', '..'));

function validTranscriptPath(p, env = process.env) {
  const real = underRoots(p, [brain(env)], '.jsonl');
  if (!real || !real.endsWith(path.sep + LOG)) return null;
  return UUID.test(idOf(real)) ? real : null;
}

// ---- the transcript ----------------------------------------------------------

function typed(content) {
  const all = [...String(content || '').matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)].map((m) => m[1].trim());
  if (all.length) return all.join('\n\n');
  // Another layout: whatever is in no tag.
  return String(content || '').replace(/<([A-Z_]{4,})>[\s\S]*?(?:<\/\1>|$)/g, '').trim();
}

// Its argument names, as the readers of tool calls know them.
const NAMES = {
  Path: 'path', AbsolutePath: 'path', TargetFile: 'path', FilePath: 'path', DirectoryPath: 'dir_path', SearchPath: 'dir_path',
  CommandLine: 'command', Cwd: 'cwd', Query: 'query', Url: 'url', Pattern: 'pattern',
};
const ITS_OWN = /^(?:WaitMsBeforeAsync|toolSummary|toolAction|waitForPreviousTools)$/;
function plainArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args && typeof args === 'object' ? args : {})) {
    if (ITS_OWN.test(k)) continue;
    let val = v;
    if (typeof v === 'string' && /^["[{]/.test(v)) { try { val = JSON.parse(v); } catch (_) { /* as it is */ } }
    out[Object.hasOwn(NAMES, k) ? NAMES[k] : k] = val;
  }
  return out;
}

const STAMPS = /^(?:(?:Created|Completed) At: .*\n?)+/;
const FAILED = { ERROR: true, CANCELED: true, CANCELLED: true };

function normalizeEntry(e) {
  if (!e || typeof e !== 'object' || !Number.isInteger(e.step_index)) return [];
  const at = e.step_index;
  const id = `s${at}`;
  const ts = e.created_at || '';
  if (e.type === 'USER_INPUT') {
    const t = typed(e.content);
    if (!t) return [];
    if (/^\/\w/.test(t)) return [{ k: 'cmd', id, ts, text: clip(t, 400).text }];
    return [{ k: 'user', id, ts, text: clip(t, TEXT_MAX).text }];
  }
  if (e.source !== 'MODEL') return [];
  if (e.type === 'PLANNER_RESPONSE') {
    const evs = [];
    const t = typeof e.content === 'string' ? e.content.trim() : '';
    if (t) evs.push({ k: 'text', id, ts, mid: id, text: clip(t, TEXT_MAX).text });
    (Array.isArray(e.tool_calls) ? e.tool_calls : []).forEach((c, i) => {
      if (!c || typeof c !== 'object') return;
      const args = plainArgs(c.args);
      evs.push({ k: 'tool', id: `s${at + 1 + i}`, ts, mid: id, name: c.name || 'tool', summary: argSummary(args), detail: argDetail(args), path: toolPath(args), near: toolPlaces(args) });
    });
    return evs;
  }
  if (e.status !== 'DONE' && !FAILED[e.status]) return []; // still at it
  const c = clip((typeof e.content === 'string' ? e.content : e.error || '').replace(STAMPS, ''), RESULT_MAX);
  return [{ k: 'result', id: `${id}:r`, ts, for: id, error: !!FAILED[e.status] || !!e.exit_code, text: c.text, truncated: c.truncated }];
}

const PREFILTER = /"type":\s*"USER_INPUT"|"source":\s*"MODEL"/;
function readEvents(file, offset) { return readJsonl(file, offset, normalizeEntry, PREFILTER); }

// ---- which conversation --------------------------------------------------------

// What agy keeps about its conversations. -> Map(id -> { dirs, title, child })
function summaries(ids, env) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = readDb(path.join(dataDir(env), 'conversation_summaries.db'), (all) => all(
    `SELECT conversation_id id, title, preview, workspace_uris uris, parent_conversation_id parent
     FROM conversation_summaries WHERE conversation_id IN (${ids.map(() => '?').join(',')})`, ...ids), []);
  for (const r of rows) {
    let dirs = [];
    try { dirs = JSON.parse(r.uris).filter((u) => /^file:/.test(u)).map((u) => fileURLToPath(u)); } catch (_) { /* none */ }
    out.set(r.id, { dirs, title: String(r.title || r.preview || '').replace(/\s+/g, ' ').trim().slice(0, 120), child: !!r.parent });
  }
  return out;
}

function sessionCwd(file, env = process.env) {
  const id = idOf(file);
  const s = summaries([id], env).get(id);
  return (s && s.dirs[0]) || '';
}

// When it began: its first step.
function startedAt(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65536);
    const m = /"created_at":\s*"([^"]+)"/.exec(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)));
    return m ? Date.parse(m[1]) : NaN;
  } catch (_) { return NaN; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function discover({ cwd, since = 0, startedAfter = 0 } = {}, env = process.env) {
  let names;
  try { names = fs.readdirSync(brain(env)); } catch (_) { return []; }
  let found = [];
  for (const id of names) {
    if (!UUID.test(id)) continue;
    const p = transcriptFor(id, env);
    let m;
    try { m = fs.statSync(p).mtimeMs; } catch (_) { continue; }
    if (m >= since) found.push({ id, path: p, mtime: m });
  }
  found = found.sort((a, b) => b.mtime - a.mtime).slice(0, 30);
  const about = summaries(found.map((f) => f.id), env);
  const out = [];
  for (const f of found) {
    const s = about.get(f.id);
    if (!s || s.child) continue; // (a child: a subagent's)
    if (cwd && !s.dirs.some((d) => path.resolve(d) === path.resolve(cwd))) continue;
    // created_at has whole seconds.
    if (startedAfter && !(startedAt(f.path) >= startedAfter - 1000)) continue;
    out.push({ ...f, title: s.title });
  }
  return out;
}

// Can a process be asked which conversation is its own? Then none is guessed.
const asksProcess = (platform = process.platform) => platform === 'linux';

// The conversation the process `pid` has open. -> { id, path, cwd, at } | null
function running(pid, env = process.env, proc = '/proc') {
  let fds;
  try { fds = fs.readdirSync(path.join(proc, String(pid), 'fd')); } catch (_) { return null; }
  const dir = path.join(dataDir(env), 'conversations') + path.sep;
  const found = new Map();
  for (const fd of fds) {
    let to;
    try { to = fs.readlinkSync(path.join(proc, String(pid), 'fd', fd)); } catch (_) { continue; }
    const id = to.startsWith(dir) && path.basename(to).replace(/\.db$/, '');
    if (!id || !UUID.test(id) || found.has(id)) continue;
    try { found.set(id, fs.statSync(transcriptFor(id, env)).mtimeMs); } catch (_) { /* nothing said in it yet */ }
  }
  if (!found.size) return null;
  const about = summaries([...found.keys()], env);
  // A subagent's is open beside its own.
  const own = [...found].filter(([id]) => !(about.get(id) || {}).child).sort((a, b) => b[1] - a[1])[0];
  if (!own) return null;
  return { id: own[0], path: transcriptFor(own[0], env), cwd: ((about.get(own[0]) || {}).dirs || [])[0] || '', at: Date.now() };
}

// `agy --conversation <id>`: which one is no question. -> id | null
function namedConversation(cmd) {
  const t = split(cmd).slice(1);
  for (let i = 0; i < t.length; i++) {
    const m = /^(--conversation|--resume|-r)(?:=(.*))?$/.exec(t[i]);
    const v = m && (m[2] !== undefined ? m[2] : t[i + 1]);
    if (v && UUID.test(v)) return v.toLowerCase();
  }
  return null;
}

// ---- commands --------------------------------------------------------------------

// Built-in slash commands (antigravity.google/docs/cli/reference, 1.6).
const BUILTIN_COMMANDS = [
  ['add-dir', 'Add a directory to the workspace'],
  ['agents', 'Custom agents and background subagents'],
  ['artifact', 'Review artifacts'],
  ['boost', 'Deep reasoning with several agents'],
  ['browser', 'Give a task to the browser subagent'],
  ['btw', 'Ask a side question without interrupting'],
  ['changelog', 'Release notes'],
  ['clear', 'Start a new conversation'],
  ['compact', 'Summarize the conversation to free context'],
  ['config', 'Settings'],
  ['context', 'Show context usage'],
  ['copy', 'Copy the last response'],
  ['credits', 'Remaining AI credits'],
  ['diff', 'View changes'],
  ['effort', 'Set the reasoning effort'],
  ['exit', 'Exit the CLI'],
  ['feedback', 'Send feedback'],
  ['fork', 'Branch the conversation'],
  ['goal', 'Work until a goal is met'],
  ['grill-me', 'Be interviewed before the work starts'],
  ['help', 'Help'],
  ['hooks', 'Browse active hooks'],
  ['keybindings', 'Edit keyboard shortcuts'],
  ['learn', 'Turn corrections into rules or skills'],
  ['logout', 'Sign out'],
  ['mcp', 'Manage MCP servers'],
  ['model', 'Choose the model'],
  ['open', 'Open a path in the default editor'],
  ['permissions', 'Manage tool permissions'],
  ['plan', 'Draft a plan to review'],
  ['plugin', 'Manage plugins'],
  ['projects', 'Manage projects'],
  ['remote-control', 'Turn Remote Control on or off'],
  ['rename', 'Rename the conversation'],
  ['resume', 'Open an earlier conversation'],
  ['rewind', 'Go back to an earlier message'],
  ['schedule', 'Set a timer or a recurring task'],
  ['skills', 'Browse skills'],
  ['statusline', 'Customize the status line'],
  ['swarm', 'Work with a swarm of agents'],
  ['tasks', 'Background tasks'],
  ['teamwork', 'Work with a team of agents'],
  ['theme', 'Color scheme'],
  ['thinking', "Show or hide the model's thinking"],
  ['title', 'Turn terminal title updates on or off'],
  ['usage', 'Show quota usage'],
  ['voice', 'Dictate'],
];

// A skill is a command too: <dir>/<name>/SKILL.md, unless it says otherwise.
function skillCommands(dir) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; }
  const out = [];
  for (const e of ents) {
    let head;
    try { head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(path.join(dir, e.name, 'SKILL.md'), 'utf8').slice(0, 8192)); } catch (_) { continue; }
    const field = (k) => { const m = head && new RegExp(`^${k}:[ \\t]*(.+)$`, 'm').exec(head[1]); return m ? m[1].trim().replace(/^(["'])(.*)\1$/, '$2') : ''; };
    if (field('disable-slash-command') === 'true') continue;
    const name = field('name') || e.name;
    if (!/^[\w:.-]{1,100}$/.test(name)) continue;
    const desc = field('description');
    out.push({ name, desc: /^[>|][+-]?$/.test(desc) ? '' : desc.slice(0, 160), kind: 'skill' });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function commandList({ cwd } = {}, env = process.env) {
  const out = BUILTIN_COMMANDS.map(([name, desc]) => ({ name, desc, kind: 'builtin' }));
  const seen = new Set(out.map((c) => c.name));
  const gemini = path.dirname(dataDir(env));
  const dirs = [
    ...(cwd ? [path.join(cwd, '.agents', 'skills')] : []),
    path.join(dataDir(env), 'skills'), path.join(gemini, 'config', 'skills'), path.join(gemini, 'skills'),
  ];
  for (const d of dirs) for (const c of skillCommands(d)) { if (!seen.has(c.name)) { seen.add(c.name); out.push(c); } }
  return out;
}

module.exports = {
  id: 'agy', dataDir, validTranscriptPath, transcriptFor, normalizeEntry, readEvents, sessionCwd, discover, running, asksProcess, namedConversation, commandList,
  BUILTIN_COMMANDS,
};
