'use strict';

// What the user called a window: a title and a description, free text, kept
// apart from the engine's own window name (tmux allows few characters there
// and hearthd reuses it as an address). One small JSON file per window, keyed
// like the agent records (lib/claude-transcript.js windowKeyFiles), in
// <sessionsDir>/meta/. Forgotten when the window is killed, and when a new
// window takes over a reused index.

const fs = require('fs');
const path = require('path');

const TITLE_MAX = 60;
const DESC_MAX = 240;

function metaDir(sessionsDir) { return path.join(sessionsDir, 'meta'); }

// Free text, one line, no control characters.
function tidy(s, max) {
  // eslint-disable-next-line no-control-regex
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function read(sessionsDir, files) {
  for (const f of files || []) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(metaDir(sessionsDir), f), 'utf8')); } catch (_) { continue; }
    if (!j || typeof j !== 'object') continue;
    return {
      title: tidy(j.title, TITLE_MAX),
      description: tidy(j.description, DESC_MAX),
      created: Number.isFinite(j.created) ? j.created : 0,
    };
  }
  return null;
}

// Merge `patch` ({ title?, description? }) into the window's meta. -> the
// stored meta, or null when it could not be written.
function write(sessionsDir, files, patch, now = Date.now()) {
  const file = files && files[0];
  if (!file) return null;
  const cur = read(sessionsDir, files) || { title: '', description: '', created: now };
  const next = {
    title: patch.title !== undefined ? tidy(patch.title, TITLE_MAX) : cur.title,
    description: patch.description !== undefined ? tidy(patch.description, DESC_MAX) : cur.description,
    created: cur.created || now,
  };
  const d = metaDir(sessionsDir);
  try {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    const out = path.join(d, file);
    const tmp = `${out}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(tmp, out);
    return next;
  } catch (_) { return null; }
}

function forget(sessionsDir, files) {
  for (const f of files || []) { try { fs.unlinkSync(path.join(metaDir(sessionsDir), f)); } catch (_) {} }
}

module.exports = { read, write, forget, tidy, metaDir, TITLE_MAX, DESC_MAX };
