'use strict';

// Custom agents (#144): any terminal AI coding CLI, described in a config file
// instead of an adapter in the source. The chat view then treats its window as
// an agent: linked composer typing into its input line, its slash commands as
// suggestions, numbered/marked choices as tappable cards, its working line as
// status, and a "New window" button when it has a launch command.
//
// File: $HEARTHBAY_AGENTS_FILE, default ~/.hearthbay/agents.json; or inline
// JSON in $HEARTHBAY_AGENTS (merged over the file). Re-read when it changes,
// no restart needed. One object, keyed by id:
//
//   {
//     "aider": {
//       "label": "Aider",                     display name (default: the id)
//       "cmd": "aider --no-pretty",           launch command: adds a New window
//                                             button (optional)
//       "process": "aider",                   how it shows in the process list:
//                                             a command name, or "/regex/"
//                                             (default: cmd's first word, else
//                                             the id)
//       "prompt": ">",                        input line glyph(s) (default ❯›>)
//       "box": ["line"],                      how the input line is drawn: rule
//                                             (─── above and below), round
//                                             (╭╮╰╯), square (┌┐└┘), half (▀▄),
//                                             line (a bare prompt row) (default:
//                                             rule, round, square, half)
//       "screen": "/regex/",                  text only it shows; lets the
//                                             screen alone identify it (Windows,
//                                             or started under another name)
//       "working": "/regex/",                 its busy line (default: one with
//                                             "esc/ctrl+c to interrupt/cancel")
//       "mode": "/(plan|auto) mode/",         first group = its mode, if any
//       "footer": "/regex/",                  rows under the box that are never
//                                             menu items
//       "commands": ["/add  Add files", { "name": "/drop", "desc": "..." }],
//       "choice": "enter"                     how a numbered choice is answered:
//                                             "key" (the digit alone, as TUIs
//                                             take it) or "enter" (digit, then
//                                             Enter: line-based CLIs) (default
//                                             key)
//     }
//   }
//
// Nothing here is trusted from the browser: the client gets the spec without
// cmd; launches still go by tool id through the server's registry.

const fs = require('fs');
const os = require('os');
const path = require('path');

const ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED = new Set(['claude', 'agy', 'gemini', 'copilot', 'codex', 'opencode', 'generic', 'shell', 'auto']);
const KINDS = new Set(['rule', 'round', 'square', 'half', 'line']);

function file(env = process.env) {
  return env.HEARTHBAY_AGENTS_FILE || path.join(os.homedir(), '.hearthbay', 'agents.json');
}

// "/re/flags" -> { source, flags }; a plain string -> null (caller decides).
function regexSpec(v, what, errs) {
  if (v == null || v === '') return null;
  const s = String(v);
  const m = /^\/(.+)\/([imsu]*)$/s.exec(s);
  if (!m) return null;
  try { new RegExp(m[1], m[2]); } catch (e) { errs.push(`${what}: bad regex (${e.message})`); return undefined; }
  if (m[1].length > 400) { errs.push(`${what}: regex too long`); return undefined; }
  return { source: m[1], flags: m[2] };
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
// A field that may be a word (matched literally) or a /regex/.
function patternOf(v, what, errs, wordRe) {
  if (v == null || v === '') return null;
  const r = regexSpec(v, what, errs);
  if (r !== null) return r;
  return { source: wordRe(esc(String(v))), flags: 'i' };
}

function commandsOf(list, id, errs) {
  if (list == null) return [];
  if (!Array.isArray(list)) { errs.push(`${id}.commands: must be a list`); return []; }
  const out = [];
  for (const c of list.slice(0, 300)) {
    let name, desc = '';
    if (typeof c === 'string') {
      const m = /^\s*(\S+)(?:\s+(.*))?$/.exec(c);
      if (!m) continue;
      name = m[1]; desc = (m[2] || '').trim();
    } else if (c && typeof c === 'object' && typeof c.name === 'string') {
      name = c.name.trim(); desc = typeof c.desc === 'string' ? c.desc.trim() : '';
    } else continue;
    // Slash commands; listed without the "/" like the built-in agents' lists.
    if (!/^\/?[\w:.-]{1,60}$/.test(name)) { errs.push(`${id}.commands: skipped "${String(name).slice(0, 40)}" (a /command)`); continue; }
    out.push({ name: name.replace(/^\//, ''), desc: desc.slice(0, 200), kind: 'custom' });
  }
  return out;
}

// One entry -> { id, label, cmd, proc (RegExp), client (spec for the browser) }
// or null with errs filled.
function normalize(id, s, errs) {
  if (!ID_RE.test(id)) { errs.push(`"${id}": ids are lowercase letters, digits, - and _`); return null; }
  if (RESERVED.has(id)) { errs.push(`"${id}": built in; pick another id`); return null; }
  if (!s || typeof s !== 'object' || Array.isArray(s)) { errs.push(`${id}: must be an object`); return null; }
  const n = errs.length;
  const label = s.label ? String(s.label).slice(0, 40) : id;
  const cmd = s.cmd == null ? '' : String(s.cmd).trim();
  if (/[\r\n]/.test(cmd)) errs.push(`${id}.cmd: one line only`);
  const first = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(\S+)/.exec(cmd);
  const word = first ? path.basename(first[1]).replace(/\.(exe|cmd|ps1)$/i, '') : id;
  // In a ps line the program shows as a word: "aider ...", "/usr/bin/aider",
  // or a script under an interpreter ("python3 .../bin/aider").
  const proc = patternOf(s.process == null ? word : s.process, `${id}.process`, errs,
    (w) => `(^|[\\s/\\\\])${w}(\\.exe|\\.cmd|\\.py|\\.js)?(\\s|$)`);
  // A pattern, or words that say more than a program's name ("python -m x").
  const procIsRegex = /^\/.+\/[imsu]*$|\s/s.test(s.process == null ? word : String(s.process));
  const glyphs = s.prompt == null ? '❯›>' : String(s.prompt).replace(/\s/g, '');
  if (!glyphs || glyphs.length > 8) errs.push(`${id}.prompt: 1-8 glyphs`);
  let box = s.box == null ? ['rule', 'round', 'square', 'half'] : [].concat(s.box).map(String);
  if (box.includes('any')) box = ['rule', 'round', 'square', 'half', 'line'];
  if (!box.length || box.some((k) => !KINDS.has(k))) errs.push(`${id}.box: one or more of ${[...KINDS].join(', ')}`);
  const screen = regexSpec(s.screen, `${id}.screen`, errs) ?? (s.screen ? { source: esc(String(s.screen)), flags: '' } : null);
  const working = regexSpec(s.working, `${id}.working`, errs) ?? (s.working ? { source: esc(String(s.working)), flags: 'i' } : null);
  const mode = regexSpec(s.mode, `${id}.mode`, errs);
  const footer = regexSpec(s.footer, `${id}.footer`, errs);
  const commands = commandsOf(s.commands, id, errs);
  const choice = s.choice == null ? 'key' : String(s.choice);
  if (!/^(key|enter)$/.test(choice)) errs.push(`${id}.choice: "key" or "enter"`);
  if (errs.length > n) return null;
  return {
    id, label, cmd, word,
    proc: proc ? new RegExp(proc.source, proc.flags) : null,
    procIsRegex,
    commands,
    client: { id, label, prompt: glyphs, box, screen, working, mode, footer, choice },
  };
}

function parse(text, where, errs) {
  let j;
  try { j = JSON.parse(text); } catch (e) { errs.push(`${where}: not valid JSON (${e.message})`); return {}; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) { errs.push(`${where}: must be an object of { id: {...} }`); return {}; }
  return j;
}

// -> { list: [normalized], errors: [string] }
function build(env = process.env) {
  const errs = [];
  let raw = {};
  const f = file(env);
  let text = null;
  try { text = fs.readFileSync(f, 'utf8'); } catch (_) { /* none */ }
  if (text != null && text.trim()) Object.assign(raw, parse(text, f, errs));
  if (env.HEARTHBAY_AGENTS && env.HEARTHBAY_AGENTS.trim()) Object.assign(raw, parse(env.HEARTHBAY_AGENTS, 'HEARTHBAY_AGENTS', errs));
  const list = [];
  for (const [id, s] of Object.entries(raw).slice(0, 32)) {
    const a = normalize(id, s, errs);
    if (a) list.push(a);
  }
  return { list, errors: errs };
}

// Cached by the file's mtime (and the env value): edits apply without a
// restart. Errors are logged once per change.
let cache = { key: null, value: { list: [], errors: [] } };
function load(env = process.env, log = console.warn) {
  let mt = 0;
  try { mt = fs.statSync(file(env)).mtimeMs; } catch (_) { /* none */ }
  const key = `${file(env)}|${mt}|${env.HEARTHBAY_AGENTS || ''}`;
  if (cache.key !== key) {
    cache = { key, value: build(env) };
    for (const e of cache.value.errors) log(`[agents] ${e}`);
    if (cache.value.list.length) log(`[agents] custom: ${cache.value.list.map((a) => a.id).join(', ')}`);
  }
  return cache.value;
}

module.exports = { load, build, normalize, file, RESERVED };
