'use strict';

// Claude Code for the chat view: the transcript reader, hook and command list
// live in lib/claude-transcript.js (#144 phase 2); this adds what the other
// agents have too -- finding a session by working directory, for windows where
// claude was started by hand (no launch hook).

const fs = require('fs');
const path = require('path');
const ct = require('../claude-transcript');
const { newestFiles } = require('./common');

// ~/.claude/projects/<cwd with every non-alphanumeric as "-">/<session>.jsonl
function projectSlug(cwd) {
  return String(cwd || '').replace(/[^A-Za-z0-9]/g, '-');
}

function firstPrompt(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.toString('utf8', 0, n).split('\n')) {
      if (!/"type":\s*"user"/.test(line)) continue;
      let e;
      try { e = JSON.parse(line); } catch (_) { continue; }
      for (const ev of ct.normalizeEntry(e)) if (ev.k === 'user') return ev.text.slice(0, 120);
    }
  } catch (_) { /* unreadable */ } finally { if (fd !== undefined) fs.closeSync(fd); }
  return '';
}

function discover({ cwd, since = 0 } = {}, env = process.env) {
  if (!cwd) return [];
  const out = [];
  for (const root of ct.projectsDirs ? ct.projectsDirs(env) : []) {
    for (const f of newestFiles(path.join(root, projectSlug(cwd)), /^[0-9a-f-]{36}\.jsonl$/, { since, limit: 5 })) {
      out.push({ id: path.basename(f.p, '.jsonl'), path: f.p, mtime: f.m, title: firstPrompt(f.p) });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// The session a running Claude is in, by its own note of it:
// <config>/sessions/<pid>.json, written when it starts, on /clear and when it
// resumes another, removed when it exits (since 2.1.7x).
// -> { id, path, at } | null. at: when the note was last changed.
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function* notes(pid, env) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  for (const root of ct.projectsDirs(env)) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(path.dirname(root), 'sessions', `${pid}.json`), 'utf8')); } catch (_) { continue; }
    if (!j || j.pid !== pid || !UUID.test(j.sessionId) || typeof j.cwd !== 'string' || !j.cwd) continue;
    if (j.kind && j.kind !== 'interactive') continue; // `claude -p`, a background job
    yield { root, j };
  }
}
function running(pid, env = process.env) {
  for (const { root, j } of notes(pid, env)) {
    const name = `${j.sessionId}.jsonl`;
    const own = path.join(root, projectSlug(j.cwd), name);
    const file = fs.existsSync(own) ? own : findSession(root, name);
    // No file before the first message. With one sent, it is kept somewhere
    // else: an empty conversation would hide the one on the screen.
    if (!file && j.promptedAt) return null;
    return { id: j.sessionId, path: file || own, cwd: j.cwd, at: Number(j.updatedAt) || Number(j.startedAt) || 0 };
  }
  return null;
}
// What the session is called, by the same note: the name the user gave it
// (/rename, the desktop app) or the one Claude found. Older versions have none.
// -> { name, source: 'user' | 'agent' }, name '' for a session without one, or
// null: no session of this process is noted.
const NAMED_BY = { user: 'user', auto: 'agent' };
function sessionName(pid, env = process.env) {
  for (const { j } of notes(pid, env)) {
    const source = Object.hasOwn(NAMED_BY, j.nameSource) ? NAMED_BY[j.nameSource] : null;
    return source && typeof j.name === 'string' && j.name.trim() ? { name: j.name, source } : { name: '', source: '' };
  }
  return null;
}
// What the session is doing, by the same note:
//   busy     a turn is running, or it has ended and a workflow (or another
//            thing that Claude itself waits for) has not
//   shell    the turn has ended; a command it left in the background has not
//   waiting  a question or a dialog is open
//   idle     nothing is running
// Not a documented file. `claude agents --json` is, but says "busy" for
// "shell" too, and a dev server would keep a session busy for good. So what
// isn't known here is '' and decides nothing.
// null: no session of this process is noted.
const DOING = ['busy', 'shell', 'waiting', 'idle'];
function sessionStatus(pid, env = process.env) {
  for (const { j } of notes(pid, env)) return DOING.includes(j.status) ? j.status : '';
  return null;
}
// The reply its last turn ended with: { text, at }, or null while there is none
// (the last thing in the transcript is a prompt, or a tool still at work).
async function lastReply(pid, env = process.env) {
  const s = running(pid, env);
  if (!s) return null;
  const { events } = await ct.readEvents(s.path, -1);
  const last = events[events.length - 1];
  if (!last || last.k !== 'text') return null;
  return { text: last.text, at: Date.parse(last.ts) || 0 };
}
// The id under which claude.ai, and so Claude sessions on other machines, know
// a session: of a cloud machine, or of one with Remote Control on. The same
// one is written cse_... and session_...; messages take the second.
const REMOTE = /^(?:session|cse)_([A-Za-z0-9]{8,64})$/;
function remoteId(v) {
  const m = REMOTE.exec(typeof v === 'string' ? v : '');
  return m ? `session_${m[1]}` : '';
}
// That id for a session running here, by the same note (bridgeSessionId, null
// while Remote Control is off), or ''. Not a documented field.
function remoteIdOf(sessionId, env = process.env) {
  let best = null;
  for (const root of new Set(ct.projectsDirs(env))) {
    const dir = path.join(path.dirname(root), 'sessions');
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const n of names) {
      if (!/^\d+\.json$/.test(n)) continue;
      let j;
      try { j = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch (_) { continue; }
      // A crash leaves its note behind: the latest one counts.
      if (j && j.sessionId === sessionId && (!best || (Number(j.updatedAt) || 0) > (Number(best.updatedAt) || 0))) best = j;
    }
  }
  return best ? remoteId(best.bridgeSessionId) : '';
}
// It stays in the folder of the directory the session was started in.
function findSession(root, name) {
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch (_) { return null; }
  for (const d of dirs) {
    const f = path.join(root, d, name);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

module.exports = {
  id: 'claude',
  validTranscriptPath: (p, env) => ct.validTranscriptPath(p, env),
  readEvents: (file, offset) => ct.readEvents(file, offset),
  commandList: (map) => (map && map.path ? ct.commandList(map.path)
    : ct.BUILTIN_COMMANDS.map(([name, desc]) => ({ name, desc, kind: 'builtin' }))),
  discover,
  running,
  sessionName,
  sessionStatus,
  lastReply,
  remoteId,
  remoteIdOf,
  projectSlug,
};
