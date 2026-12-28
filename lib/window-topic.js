'use strict';

// What an agent's window is about, in a few words: the name Claude Code gives
// its session (lib/agents/claude.js), else the terminal title, where that says
// more than which program runs and where. Nothing here touches the system.

const TOPIC_MAX = 120;

// One line without control characters, and without the marks that turn the
// reading direction: a title comes from whatever runs in the window.
function oneLine(s, max = TOPIC_MAX) {
  const t = String(s == null ? '' : s).slice(0, 4000)
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\p{Cc}\s]+/gu, ' ').trim();
  return t.slice(0, max).replace(/[\ud800-\udbff]$/, '').trim(); // not half an emoji
}

const NAMES = 'claude(?: code)?|(?:google )?antigravity(?: cli)?|agy|(?:google )?gemini(?: cli)?|(?:openai )?codex(?: cli)?|(?:github )?copilot(?: cli)?|opencode|oc|qwen(?: code)?|crush';
const AGENT = new RegExp(`^(?:${NAMES})$`, 'i');
// Shells, and what starts an agent: npm names the terminal after itself.
const PROGRAM = /^(?:sh|bash|dash|zsh|fish|ksh|tcsh|nu|cmd|pwsh|(?:windows )?powershell(?: [\d.]+)?|command prompt|node|bun|deno|npm|npx|(?:npm exec|npx|bunx|pnpx|uvx) \S+)$/i;
const FILE = /^(?:~?[\\/]\S*|~|~?\/[^/\s]+\/.*|~\\.*|[A-Za-z]:[\\/].*|\\\\.*|\S+\.(?:exe|cmd|bat|com|ps1))$/i;
// "user@host: ~/proj", as many shells set it.
const PROMPT = /^[^\s@]+@[^\s@:]+(?::\s*(?:[~\\/].*)?)?$/;
// Git Bash and its kin: "MINGW64:/c/proj".
const MSYS = /^(?:MINGW|MSYS|UCRT|CLANG)\w*:(?:[~\\/].*)?$/i;
// The command that started it: "crush /path/to/proj", "claude --resume".
const COMMAND = /^(?:command )?(\S+) (?:--?\w|~|\.|[\\/]|[A-Za-z]:[\\/])/;
const STARTS = ['claude', 'agy', 'gemini', 'codex', 'copilot', 'opencode', 'qwen', 'crush'];
// Gemini CLI says how it is doing, not what it is on.
const STATUS = /^(?:ready|working|action required)\s*(?:…|\.{3}|_)?\s*(?:\(.*\))?$/i;
const ADMIN = /^(?:administrator|administrateur|administrador|amministratore)\s*:\s*/i;
// A spinner or status sign in front, set off by a space. tmux-windows prints
// "_" for each column of one.
const SIGN = /^(?:(?:[\p{So}·•∗*]\ufe0f?|_+)\s+)+/u;

const fold = (s) => String(s || '').normalize('NFC').toLowerCase();

// host: this computer's name. words: more names that say nothing by themselves,
// like the folder's and those of custom agents. programs: what starts those.
function topicFromTitle(title, { host = '', words = [], programs = [] } = {}) {
  let t = oneLine(title, 400);
  for (let was = null; was !== t;) { was = t; t = t.replace(ADMIN, '').replace(SIGN, ''); }
  t = t.replace(/^(?:[\p{So}·•∗*]\ufe0f?|_+)$/u, '');
  const opencode = /^OC \|\s*(.*)$/.exec(t);
  if (opencode) return oneLine(opencode[1]);
  const known = new Set(words.filter(Boolean).map(fold));
  const short = fold(host).split('.')[0];
  const empty = (s) => !s || known.has(fold(s)) || AGENT.test(s) || PROGRAM.test(s) || FILE.test(s) || PROMPT.test(s) || MSYS.test(s)
    || (!!short && !/\s/.test(s) && fold(s).split('.')[0] === short);
  const command = COMMAND.exec(t);
  if (empty(t) || STATUS.test(t) || (command && [...STARTS, ...programs].includes(command[1]))) return '';
  if (t.split(/\s+[-–—|·]\s+|:\s+/).every(empty)) return ''; // "Qwen - proj"
  return oneLine(t);
}

// session: { name, source } the agent's own record has, or null.
// -> { topic, topicSource }
function topicOf({ agent, session = null, title = '', host = '', words = [], programs = [] }) {
  if (!agent) return { topic: '', topicSource: '' };
  const name = session ? oneLine(session.name) : '';
  if (name) return { topic: name, topicSource: session.source };
  const topic = topicFromTitle(title, { host, words, programs });
  return { topic, topicSource: topic ? 'terminal' : '' };
}

// What a window is called wherever it is named: the user's title for it, what
// it is about, the engine's own name.
function displayName(w, { title = '', topic = '' } = {}) {
  return title || topic || w.name || `${w.session}:${w.index}`;
}

module.exports = { TOPIC_MAX, oneLine, topicFromTitle, topicOf, displayName };
