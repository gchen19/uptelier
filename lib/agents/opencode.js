'use strict';

// OpenCode 2 (opencode.ai) for the chat view. Checked against 2.6.7.
//
// Conversations are in one SQLite database, <data>/opencode/opencode.db, where
// <data> is $XDG_DATA_HOME or ~/.local/share:
//   session_v2       id, parent_id (a subagent's), directory, title, time_created, time_updated
//   session_message  id, session_id, type, seq, time_created, data (JSON)
//     user       { text, files }
//     assistant  { time: { created, completed }, finish, error }: one step of
//                the model; what it said and did is in session_part
//     shell      { command, output: { output }, exit }: "!command"
//     compaction, idle { outcome: 'succeeded' | 'failed' | 'interrupted' }, ...
//   session_part     message_id, ordinal, type, data (JSON)
//     text { text }, reasoning,
//     tool { id, name, state: { status, input, content: [{ text }], error, metadata } }
// OpenCode 1 kept its own in other tables; its screen is shown instead.
//
// A transcript is a file everywhere else, so one here is written as
// "<database>#<session id>". Offsets are message numbers (seq), not bytes.
//
// Window mapping: `opencode --session <id>` starts a session with that id when
// there is none, so Uptelier chooses it at launch, as for Copilot. OpenCode 1
// doesn't, so that is only done where version 2 has made its database;
// otherwise the session is found as Codex's is.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { startOf, split } = require('../../public/agent-start');
const { readDb } = require('./sqlite');
const { toolPath, toolPlaces, clip, argSummary, argDetail, underRoots, RESULT_MAX, TEXT_MAX } = require('./common');

const MESSAGES_TAIL = 300; // a first load shows at most this many messages
const SESSION = /^ses_[A-Za-z0-9]{8,60}$/;

function dataDir(env = process.env) {
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode');
}
function configDir(env = process.env) {
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode');
}
const database = (env) => path.join(dataDir(env), 'opencode.db');
const transcriptFor = (id, env = process.env) => `${database(env)}#${id}`;
function parts(p) {
  const i = String(p).lastIndexOf('#');
  return { db: p.slice(0, i), sid: p.slice(i + 1) };
}

function validTranscriptPath(p, env = process.env) {
  if (typeof p !== 'string' || !p.includes('#')) return null;
  const { db, sid } = parts(p);
  const real = SESSION.test(sid) ? underRoots(db, [dataDir(env)], '.db') : null;
  return real && path.basename(real) === 'opencode.db' ? `${real}#${sid}` : null;
}

// ---- the conversation ----------------------------------------------------------

const json = (s) => { try { const j = JSON.parse(s); return j && typeof j === 'object' ? j : {}; } catch (_) { return {}; } };
const stamp = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : '');

function toolEvents(p, mid, ts) {
  const s = p.state && typeof p.state === 'object' ? p.state : {};
  const id = `${mid}:${p.id}`; // (a provider may use a call's id again)
  const evs = [{ k: 'tool', id, ts, mid, name: p.name || 'tool', summary: argSummary(s.input), detail: argDetail(s.input), path: toolPath(s.input), near: toolPlaces(s.input) }];
  if (s.status === 'completed' || s.status === 'error') {
    const said = (Array.isArray(s.content) ? s.content : []).map((c) => (c && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n');
    const c = clip(said || (s.error && s.error.message) || '', RESULT_MAX);
    evs.push({ k: 'result', id: `${id}:r`, ts, for: id, error: s.status === 'error' || !!(s.metadata && s.metadata.exit), text: c.text, truncated: c.truncated });
  }
  return evs;
}

// One message, with its parts -> events.
function normalizeMessage(m, its = []) {
  const d = json(m.data);
  const { id } = m;
  const ts = stamp(m.time_created);
  switch (m.type) {
    case 'user': {
      const t = typeof d.text === 'string' ? d.text.trim() : '';
      if (!t) return [];
      return [/^\/\w/.test(t) ? { k: 'cmd', id, ts, text: clip(t, 400).text } : { k: 'user', id, ts, text: clip(t, TEXT_MAX).text }];
    }
    case 'assistant': {
      const evs = [];
      for (const row of its) {
        const p = json(row.data);
        if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) evs.push({ k: 'text', id: `${id}:${row.ordinal}`, ts, mid: id, text: clip(p.text.trim(), TEXT_MAX).text });
        else if (p.type === 'tool' && p.id) evs.push(...toolEvents(p, id, ts));
      }
      if (d.error && d.error.message && d.error.type !== 'aborted') evs.push({ k: 'note', id: `${id}:e`, ts, text: clip(String(d.error.message), RESULT_MAX).text });
      return evs;
    }
    case 'shell': {
      const c = clip(String((d.output && d.output.output) || ''), RESULT_MAX);
      const command = { command: String(d.command || '') };
      return [{ k: 'tool', id, ts, mid: id, name: 'shell', summary: argSummary(command), detail: argDetail(command), path: '', near: toolPlaces(command) },
        { k: 'result', id: `${id}:r`, ts, for: id, error: !!d.exit, text: c.text, truncated: c.truncated }];
    }
    case 'compaction': return [{ k: 'note', id, ts, text: 'Conversation compacted' }];
    case 'idle': return d.outcome === 'interrupted' ? [{ k: 'note', id, ts, text: 'Interrupted' }] : [];
    default: return []; // what it was started with, a switch of model or agent
  }
}

// A step of the model and a command are shown when they are done.
function settled(m) {
  if (m.type !== 'assistant' && m.type !== 'shell') return true;
  const t = json(m.data).time;
  return !!(t && t.completed);
}

function readEvents(file, offset) {
  const { db, sid } = parts(file);
  // Not read this time (busy, or gone): ask again from the same place.
  const at0 = offset >= 0 ? offset : 0;
  const none = { events: [], offset: at0, size: at0, truncatedHead: false, reset: false };
  return readDb(db, (all) => {
    const size = (all('SELECT max(seq) n FROM session_message WHERE session_id = ?', sid)[0].n ?? -1) + 1;
    const reset = Number.isFinite(offset) && offset > size;
    const first = reset || !(offset >= 0);
    const rows = first
      ? all('SELECT * FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT ?', sid, MESSAGES_TAIL + 1).reverse()
      : all('SELECT * FROM session_message WHERE session_id = ? AND seq >= ? ORDER BY seq LIMIT ?', sid, offset, MESSAGES_TAIL);
    const truncatedHead = first && rows.length > MESSAGES_TAIL;
    if (truncatedHead) rows.shift();
    const events = [];
    let at = first ? 0 : offset;
    let pending = false;
    for (const m of rows) {
      if (!settled(m)) {
        // One it was cut off in (closed, crashed) has others after it.
        if (m === rows[rows.length - 1]) { pending = true; break; }
      }
      const its = m.type === 'assistant' ? all('SELECT ordinal, data FROM session_part WHERE message_id = ? ORDER BY ordinal', m.id) : [];
      events.push(...normalizeMessage(m, its));
      at = m.seq + 1;
    }
    return { events, offset: at, size, truncatedHead, reset, pending };
  }, none);
}

// Is its last turn over? null: can't say.
function turnOver(file) {
  const { db, sid } = parts(file);
  return readDb(db, (all) => {
    const last = all("SELECT type FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant', 'shell', 'compaction', 'idle') ORDER BY seq DESC LIMIT 1", sid)[0];
    return last ? last.type === 'idle' : null;
  }, null);
}

function sessionCwd(file) {
  const { db, sid } = parts(file);
  return readDb(db, (all) => (all('SELECT directory d FROM session_v2 WHERE id = ?', sid)[0] || {}).d, '') || '';
}

function discover({ cwd, since = 0, startedAfter = 0 } = {}, env = process.env) {
  const rows = readDb(database(env), (all) => all(
    `SELECT id, directory, title, time_updated FROM session_v2
     WHERE parent_id IS NULL AND time_updated >= ? AND time_created >= ? ORDER BY time_updated DESC LIMIT 200`, Math.floor(since), Math.floor(startedAfter)), []);
  return rows.filter((r) => SESSION.test(r.id) && (!cwd || path.resolve(r.directory) === path.resolve(cwd))).slice(0, 20)
    .map((r) => ({ id: r.id, path: transcriptFor(r.id, env), mtime: r.time_updated, title: String(r.title || '').slice(0, 120) }));
}

// ---- launching -----------------------------------------------------------------

// As OpenCode makes them, newest first: the time, counted down, then chance.
function newSessionId(now = Date.now()) {
  const time = BigInt.asUintN(48, ~(BigInt(now) * 4096n)).toString(16).padStart(12, '0');
  const ABC = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  return `ses_${time}${Array.from(crypto.randomBytes(14), (b) => ABC[b % 62]).join('')}`;
}

// Does the installed version start a session under an id of ours?
const takesId = (env = process.env) => readDb(database(env), (all) => all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'").length > 0, false);

// `opencode ...` -> `opencode --session <new id> ...`. One it is told to open
// is that one. -> { cmd, sessionId | null }
function withSessionId(cmd, env = process.env, id = null) {
  const args = split(cmd).slice(1);
  const at = args.findIndex((a) => /^(-s|--session)(=|$)/.test(a));
  if (at >= 0) {
    const named = args[at].includes('=') ? args[at].replace(/^[^=]*=/, '') : args[at + 1];
    return { cmd, sessionId: SESSION.test(named || '') && !args.includes('--fork') ? named : null };
  }
  // `opencode mini` has options of its own; another server has its own database.
  if (/^(?:once|continue)$/.test(startOf('opencode', args)) || args[0] === 'mini' || args.some((a) => /^--server\b/.test(a)) || !takesId(env)) return { cmd, sessionId: null };
  const sessionId = id || newSessionId();
  return { cmd: cmd.replace(/^(\S*opencode(?:\.(?:exe|cmd))?)(?=\s|$)/, `$1 --session ${sessionId}`), sessionId };
}

// ---- commands --------------------------------------------------------------------

// Built-in slash commands (the menu of 2.6.7).
const BUILTIN_COMMANDS = [
  ['agents', 'Switch agent'],
  ['automation', 'Create or manage automations'],
  ['btw', 'One-shot answer without adding to the conversation'],
  ['cd', 'Change working directory'],
  ['clear', 'Clear session'],
  ['connect', 'Connect an integration'],
  ['debug', 'View debug info'],
  ['diff', 'Open diff viewer'],
  ['editor', 'Open editor'],
  ['exit', 'Exit the app'],
  ['goal', 'Keep working until an objective is met'],
  ['help', 'Help'],
  ['highlights', 'Show release highlights'],
  ['init', 'Guided AGENTS.md setup'],
  ['mcps', 'MCP servers'],
  ['models', 'Switch model'],
  ['new', 'New session'],
  ['open', 'Open session or project'],
  ['pair', 'Pair device'],
  ['plugins', 'Plugins'],
  ['reload', 'Reload configuration'],
  ['review', 'Review changes'],
  ['sessions', 'Switch session'],
  ['settings', 'Open settings'],
  ['skills', 'Skills'],
  ['stats', 'Usage statistics'],
  ['status', 'View status'],
  ['terminal', 'New terminal'],
  ['themes', 'Switch theme'],
  ['update', 'Update OpenCode'],
  ['usage', 'View usage'],
  ['variants', 'Switch model variant'],
  ['worktrees', 'Manage workspaces'],
];

// Custom commands: <dir>/**/*.md, named by relative path (team/review.md ->
// /team/review), description from the front matter.
function markdownCommands(dir) {
  const out = [];
  const walk = (d, prefix, lvl) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (e.isDirectory()) { if (lvl < 4) walk(path.join(d, e.name), `${prefix}${e.name}/`, lvl + 1); continue; }
      if (!e.name.endsWith('.md')) continue;
      const name = prefix + e.name.slice(0, -3);
      if (!/^[\w:./-]{1,100}$/.test(name)) continue;
      let desc = '';
      try {
        const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(path.join(d, e.name), 'utf8').slice(0, 8192));
        const m = head && /^description:[ \t]*(.+)$/m.exec(head[1]);
        if (m) desc = m[1].trim().replace(/^(["'])(.*)\1$/, '$2').slice(0, 160);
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
  const bases = [...(cwd ? [path.join(cwd, '.opencode')] : []), configDir(env)];
  for (const b of bases) {
    for (const sub of ['commands', 'command']) {
      for (const c of markdownCommands(path.join(b, sub))) { if (!seen.has(c.name)) { seen.add(c.name); out.push(c); } }
    }
  }
  return out;
}

module.exports = {
  id: 'opencode', counted: true, dataDir, validTranscriptPath, transcriptFor, normalizeMessage, readEvents, sessionCwd, turnOver, discover,
  newSessionId, takesId, withSessionId, commandList, BUILTIN_COMMANDS,
};
