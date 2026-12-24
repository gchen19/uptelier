'use strict';

// Helpers shared by the per-agent transcript readers (lib/agents/*.js).
//
// Every reader turns an agent's own session record into the display events the
// chat view's TranscriptView renders (see lib/claude-transcript.js):
//   { k:'user', id, ts, text }        { k:'cmd', id, ts, text }
//   { k:'note', id, ts, text }        { k:'text', id, ts, mid, text }
//   { k:'tool', id, ts, mid, name, summary, detail, path, near }
//   { k:'result', id, ts, for, error, text, truncated }
//   { k:'cwd', cwd }   the folder the agent is in from here on
// Where a relative name in a text belongs (lib/file-refs.js): `cwd` on the
// event, else the last { k:'cwd' }, else the reader's sessionCwd(file).

const fs = require('fs');
const path = require('path');
const { readJsonl, TAIL_BYTES } = require('../jsonl-tail');

const RESULT_MAX = 4000;
const DETAIL_MAX = 4000;
const SUMMARY_MAX = 200;
const TEXT_MAX = 200000;

function clip(s, max) {
  if (typeof s !== 'string') return { text: '', truncated: false };
  return s.length > max ? { text: s.slice(0, max), truncated: true } : { text: s, truncated: false };
}

// One-line summary of a tool call's arguments: the one a person wants to see.
function argSummary(input) {
  const i = input && typeof input === 'object' ? input : {};
  const pick = i.command || i.cmd || i.file_path || i.absolute_path || i.path || i.dir_path || i.pattern
    || i.url || i.query || i.description || i.prompt || i.intent || '';
  let s = Array.isArray(pick) ? pick.join(' ') : (typeof pick === 'string' ? pick : '');
  if (!s) {
    const first = Object.values(i).find((v) => typeof v === 'string');
    s = first || '';
  }
  return clip(s.replace(/\s+/g, ' ').trim(), SUMMARY_MAX).text;
}

function argDetail(input) {
  const i = input && typeof input === 'object' ? input : {};
  const cmd = i.command || i.cmd;
  if (typeof cmd === 'string') return clip(cmd, DETAIL_MAX).text;
  if (Array.isArray(cmd)) return clip(cmd.join(' '), DETAIL_MAX).text;
  let s;
  try { s = JSON.stringify(i, null, 2); } catch (_) { s = ''; }
  return clip(s === '{}' ? '' : s, DETAIL_MAX).text;
}

// Parse a JSON string of arguments (OpenAI-style function calls), or pass an
// object through.
function parseArgs(a) {
  if (a && typeof a === 'object') return a;
  if (typeof a !== 'string') return {};
  try { const j = JSON.parse(a); return j && typeof j === 'object' ? j : { input: a }; } catch (_) { return { input: a }; }
}

// Is `p` (absolute) inside one of `roots`, symlinks resolved? Tolerates a
// file (and its directory) that doesn't exist yet: agents create both lazily,
// and a mapping can be written before either. -> the real path, or null.
function underRoots(p, roots, ext) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || (ext && !p.endsWith(ext))) return null;
  const real = [];
  for (const d of roots) { try { real.push(fs.realpathSync(d)); } catch (_) { /* not there */ } }
  if (!real.length) return null;
  const inside = (x) => real.some((r) => x.startsWith(r + path.sep));
  let cur = p;
  const tail = [];
  for (let i = 0; i < 4; i++) {
    try {
      const r = path.join(fs.realpathSync(cur), ...tail);
      return inside(r) && !tail.includes('..') ? r : null;
    } catch (_) {
      tail.unshift(path.basename(cur));
      cur = path.dirname(cur);
    }
  }
  return null;
}

// Newest files under `dir` matching `re`, walking at most `depth` levels.
// -> [{ p, m }] newest first.
function newestFiles(dir, re, { depth = 1, limit = 20, since = 0 } = {}) {
  const out = [];
  const walk = (d, lvl) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (lvl < depth) walk(p, lvl + 1); continue; }
      if (!re.test(e.name)) continue;
      let m;
      try { m = fs.statSync(p).mtimeMs; } catch (_) { continue; }
      if (m >= since) out.push({ p, m });
    }
  };
  walk(dir, 1);
  return out.sort((a, b) => b.m - a.m).slice(0, limit);
}

// The file a tool call names (chip link, #144); same rule as Claude's.
const toolPath = (input) => require('../claude-transcript').toolPath(typeof input === 'string' ? parseArgs(input) : input);

const toolPlaces = (input) => require('../claude-transcript').toolPlaces(typeof input === 'string' ? parseArgs(input) : input);

module.exports = {
  toolPath, toolPlaces,
  RESULT_MAX, DETAIL_MAX, SUMMARY_MAX, TEXT_MAX, TAIL_BYTES,
  clip, argSummary, argDetail, parseArgs, readJsonl, underRoots, newestFiles,
};
