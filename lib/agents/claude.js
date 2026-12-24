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

module.exports = {
  id: 'claude',
  validTranscriptPath: (p, env) => ct.validTranscriptPath(p, env),
  readEvents: (file, offset) => ct.readEvents(file, offset),
  commandList: (map) => (map && map.path ? ct.commandList(map.path)
    : ct.BUILTIN_COMMANDS.map(([name, desc]) => ({ name, desc, kind: 'builtin' }))),
  discover,
  projectSlug,
};
