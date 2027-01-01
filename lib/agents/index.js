'use strict';

// Agent adapters, server side (#144): which agent runs in a window, where its
// conversation is recorded, how to read it as chat-view events, and how to
// launch it so that Uptelier learns the session.
//
// Each agent module (claude, agy, gemini, copilot, codex, opencode) exports:
//   id, validTranscriptPath(p, env) -> real path | null   (allowlist of roots)
//   readEvents(file, offset) -> { events, offset, size, truncatedHead, reset,
//     pending } or a promise of it; pending: nothing more to read right now
//   counted: true where those offsets count messages, not bytes
//   sessionCwd(file) -> the folder the session was started in, '' if the record
//     doesn't say (Claude's names it per message instead; optional)
//   commandList(map, env) -> [{ name, desc, kind }] or a promise of it
//   discover({ cwd, since }, env) -> [{ id, path, mtime, title }]  newest first
//   running(pid, env) -> { id, path, cwd, at } | null  the session that process
//     is in now, where the agent says so itself (optional)
//   sessionName(pid, env) -> { name, source: 'user' | 'agent' } | null  what
//     that session is called (optional)
//   turnOver(file)         (optional) true once its last turn has ended, null unknown
//   sessionStatus(pid, env) -> 'busy' | 'shell' | 'waiting' | 'idle' | '' |
//     null  what it says it is doing, '' if unknown, null without a session
//     (optional)
//   lastReply(pid, env) -> { text, at } | null  the reply its last turn ended
//     with (optional)
//
// Window records. One small JSON file per window in sessionsDir()
// (upteld_<session>_<index>.json / tmux_<pane>.json, see claude-transcript):
//   { agent, session_id, transcript_path, ts, ... }
// written by the launch hook (Claude, Gemini), by the server at launch
// (Copilot, OpenCode: the session id is chosen up front; Codex, Antigravity:
// resolved later by discovery), or by an explicit "connect transcript" from the phone. A record
// without `agent` is Claude's (written by the original hook).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const ct = require('../claude-transcript');
const { startOf, split } = require('../../public/agent-start');

const AGENTS = {
  claude: require('./claude'),
  gemini: require('./gemini'),
  copilot: require('./copilot'),
  codex: require('./codex'),
  agy: require('./agy'),
  opencode: require('./opencode'),
};
const IDS = Object.keys(AGENTS);
const custom = require('./custom');

// A custom agent (lib/agents/custom.js) as an agent module: no transcript,
// its configured command list.
function customAgent(c) {
  return { id: c.id, custom: true, label: c.label, commandList: () => c.commands.slice() };
}
function customs() { return custom.load().list; }
function get(id) {
  if (Object.hasOwn(AGENTS, id)) return AGENTS[id]; // "constructor" is no agent
  const c = customs().find((x) => x.id === id);
  return c ? customAgent(c) : null;
}
const INTERP = /^(node|nodejs|bun|deno|npx|pnpx|bunx|python\d*(\.\d+)?|py|uv|uvx|pipx|ruby|java|sh|bash|zsh|fish|pwsh|powershell|cmd|env)$/;
function allIds() { return IDS.concat(customs().map((c) => c.id)); }

// The agent a launch command starts: its first word's basename.
function agentForCommand(cmd) {
  const m = /^\s*(?:command\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(\S+)/.exec(cmd || '');
  if (!m) return null;
  const base = path.basename(m[1]).replace(/\.(exe|cmd|ps1)$/i, '').toLowerCase();
  if (Object.hasOwn(AGENTS, base)) return base;
  // By its program name -- not an interpreter's ("node x.js" says nothing
  // about which agent; its New window button names it instead).
  if (INTERP.test(base)) return null;
  const c = customs().find((x) => x.word.toLowerCase() === base || x.id === base);
  return c ? c.id : null;
}

// ---- window records --------------------------------------------------------

function recordPath(file, env) { return path.join(ct.sessionsDir(env), file); }

function writeRecord(files, rec, env = process.env) {
  const file = files && files[0];
  if (!file) return false;
  const d = ct.sessionsDir(env);
  try {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    const out = path.join(d, file);
    const tmp = `${out}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ts: Date.now(), ...rec }), { mode: 0o600 });
    fs.renameSync(tmp, out);
    return true;
  } catch (_) { return false; }
}

// Sessions the records of other windows show already.
function takenSessions(ownFiles, env = process.env) {
  const own = new Set(ownFiles || []);
  const out = new Set();
  let names = [];
  try { names = fs.readdirSync(ct.sessionsDir(env)); } catch (_) { return out; }
  for (const n of names) {
    if (!n.endsWith('.json') || own.has(n)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(ct.sessionsDir(env), n), 'utf8'));
      if (j && typeof j.session_id === 'string') out.add(j.session_id);
    } catch (_) { /* unreadable */ }
  }
  return out;
}

// -> { agent, map: { sessionId, path, ts } | null, rec } or null (no record).
// map is null while the transcript isn't known yet (fresh launch) or its path
// fails the agent's allowlist.
function readRecord(files, env = process.env) {
  for (const f of files || []) {
    let j;
    try { j = JSON.parse(fs.readFileSync(recordPath(f, env), 'utf8')); } catch (_) { continue; }
    if (!j || typeof j !== 'object') continue;
    const agent = typeof j.agent === 'string' ? j.agent : 'claude';
    const a = get(agent);
    if (!a) return { agent: null, map: null, rec: j, file: f };
    if (!j.transcript_path && j.pending && a.discover) {
      // Launched without a way to learn the session (Codex): the newest
      // session for its cwd that started after the launch.
      const t0 = (j.since || j.ts || 0) - 2000;
      // Not one another window shows: two agents may be at work in one folder.
      const found = a.discover({ cwd: j.cwd, since: t0, startedAfter: t0 }, env);
      const taken = found.length ? takenSessions(files, env) : null;
      const hit = found.find((c) => !taken.has(c.id));
      if (hit) {
        j = { ...j, pending: false, session_id: hit.id, transcript_path: hit.path };
        writeRecord([f], j, env);
      }
    }
    const real = j.transcript_path && a.validTranscriptPath ? a.validTranscriptPath(j.transcript_path, env) : null;
    const map = real && typeof j.session_id === 'string' ? { sessionId: j.session_id, path: real, ts: j.ts || 0 } : null;
    return { agent, map, rec: j, file: f };
  }
  return null;
}

// ---- launching ---------------------------------------------------------------

// The hook command line for scripts/hooks/session-notify.js.
function hookCommand(agent, nodeBin = process.execPath) {
  const hook = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'session-notify.js');
  return `${JSON.stringify(nodeBin)} ${JSON.stringify(hook)}${agent && agent !== 'claude' ? ` --agent ${agent}` : ''}`;
}

// Per-launch settings files, written at server start. -> { claude, gemini }
function writeLaunchSettings(env = process.env, nodeBin = process.execPath) {
  const out = { claude: ct.writeHookSettings(env, nodeBin), gemini: null };
  const file = path.join(ct.settingsDir(env), 'gemini-chat-defaults.json');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(AGENTS.gemini.launchSettings(hookCommand('gemini', nodeBin), env), null, 2), { mode: 0o600 });
    out.gemini = file;
  } catch (_) { /* no hook: screen view only */ }
  return out;
}

// The line typed into a new window's shell, and the record to write for it
// before it starts. settings: writeLaunchSettings()'s result (or nulls).
// syntax: the shell the line is typed into (lib/shells.js): 'posix',
// 'powershell', 'cmd', or 'other' (no `command`, no variable prefix).
// local: false for a window whose home folder isn't this server's (WSL, an
// administrator's): its conversations can't be found from here.
// -> { line, agent, record | null }
function launch(cmd, settings = {}, { platform = process.platform, cwd = '', now = Date.now(), tool = null, syntax = null, local = true, env = process.env } = {}) {
  if (!syntax) syntax = platform === 'win32' ? 'powershell' : 'posix';
  // A custom agent's own New window button names it, whatever its command.
  const agent = (tool && customs().some((c) => c.id === tool) ? tool : null) || agentForCommand(cmd);
  const posix = syntax === 'posix';
  const how = startOf(agent, split(cmd).slice(1));
  // `command` skips shell functions and aliases of the same name: users wrap
  // agents (claude(), gemini(), copilot() that open tmux), and a wrapper
  // would take the agent out of this window.
  const bare = (c) => (posix && /^[A-Za-z]/.test(c) ? `command ${c}` : c);
  // `claude -p "..."`: prints and ends, so there is no conversation to record.
  if (agent && how === 'once') return { line: bare(cmd), agent, record: null };
  if (agent === 'claude') {
    // The SessionStart hook replaces this record with the session's own; until
    // then (the folder-trust prompt, a slow start) it says whose window this is.
    return { line: ct.claudeLaunchCommand(cmd, settings.claude, posix ? 'linux' : 'win32'), agent, record: { agent } };
  }
  if (agent === 'gemini') {
    const f = settings.gemini;
    if (!f || f.includes('"') || !/^gemini(\s|$)/.test(cmd)) return { line: bare(cmd), agent, record: { agent } };
    const line = posix ? `GEMINI_CLI_SYSTEM_DEFAULTS_PATH="${f}" command ${cmd}`
      : syntax === 'cmd' ? `set "GEMINI_CLI_SYSTEM_DEFAULTS_PATH=${f}" && ${cmd}`
        : syntax === 'powershell' ? `$env:GEMINI_CLI_SYSTEM_DEFAULTS_PATH="${f}"; ${cmd}` : cmd;
    return { line, agent, record: { agent } };
  }
  if (agent === 'copilot') {
    const r = AGENTS.copilot.withSessionId(cmd);
    if (!r.sessionId) return { line: bare(cmd), agent, record: { agent } };
    return { line: bare(r.cmd), agent, record: { agent, session_id: r.sessionId, transcript_path: AGENTS.copilot.transcriptFor(r.sessionId) } };
  }
  if (agent === 'codex') {
    // `codex resume`: the session is older than the launch, and is found once
    // it is written to.
    if (how === 'pick' || how === 'continue') return { line: bare(cmd), agent, record: { agent } };
    return { line: bare(cmd), agent, record: { agent, pending: true, cwd, since: now } };
  }
  if (agent === 'agy' && local) {
    const id = AGENTS.agy.namedConversation(cmd);
    if (id) return { line: bare(cmd), agent, record: { agent, session_id: id, transcript_path: AGENTS.agy.transcriptFor(id, env) } };
    // (continue: as for Codex.) Where agy itself can be asked, linkRunning does.
    if (how === 'continue' || AGENTS.agy.asksProcess(platform)) return { line: bare(cmd), agent, record: { agent } };
    return { line: bare(cmd), agent, record: { agent, pending: true, cwd, since: now } };
  }
  if (agent === 'opencode' && local) {
    const r = AGENTS.opencode.withSessionId(cmd, env);
    if (r.sessionId) return { line: bare(r.cmd), agent, record: { agent, session_id: r.sessionId, transcript_path: AGENTS.opencode.transcriptFor(r.sessionId, env) } };
    if (how === 'continue') return { line: bare(cmd), agent, record: { agent } };
    return { line: bare(cmd), agent, record: { agent, pending: true, cwd, since: now } };
  }
  // A custom agent: no transcript, but the record names it, so the chat view
  // knows the window is that agent's from the start.
  if (agent) return { line: bare(cmd), agent, record: { agent } };
  return { line: cmd, agent: null, record: null };
}

// ---- is the agent still running? ---------------------------------------------
// A window's record outlives its agent when the agent exits back to the shell;
// its bubbles must not stay up then (#144). The pane's process tree says.

const PACKAGES = {
  claude: ['@anthropic-ai/claude-code'], gemini: ['@google/gemini-cli'], copilot: ['@github/copilot'], codex: ['@openai/codex'],
  agy: [], opencode: ['opencode-ai', '@opencode/cli'], // (agy is one program, in no package)
};
// Agents the page can read off the screen, and nothing more: no conversation, no
// command list. Only their process has to be told apart from any other.
const SCREEN_AGENTS = { qwen: '@qwen-code/qwen-code', crush: '@charmland/crush' };
function screenAgentOf(args) {
  const prog = programOf(args);
  if (!prog) return null;
  const base = path.posix.basename(prog.replace(/\\/g, '/')).replace(/\.(exe|cmd)$/i, '');
  for (const [id, pkg] of Object.entries(SCREEN_AGENTS)) {
    if (base === id || prog === pkg || prog.startsWith(`${pkg}@`) || prog.includes(`/${pkg}/`)) return startOfProcess(id, args) === 'once' ? null : id;
  }
  return null;
}

// What a `ps` line runs: the program, or the script or package an interpreter
// or a package runner was started for. Never a later argument: "less claude",
// "tail -f ~/proj/claude/log" and "x.py --model gemini" are no agents, and a
// folder called claude is common. -> a path or name, or null.
const RUNNERS = {
  npx: /^$/, pnpx: /^$/, bunx: /^$/, uvx: /^$/, npm: /^(exec|x)$/, pnpm: /^(dlx|exec)$/, yarn: /^(dlx|exec)$/, pipx: /^run$/, uv: /^(run|x|tool)$/,
};
// Options followed by a value, which is not what runs. By program: "-u" names
// a variable for env, but means unbuffered to python.
const TAKES_VALUE = {
  env: /^(-u|--unset|-C|--chdir)$/,
  python: /^(-W|-X)$/,
  shell: /^([-+][oO]|--rcfile|--init-file)$/,
  runner: /^(-p|--package|--from|--with|--python|-c|--call|--index-url|--directory)$/,
  other: /^(-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--env-file)$/,
};
function programOf(args) { return runOf(args).prog; }
// The same, with what follows it. args: a `ps` line, or the words themselves
// where the system has them (/proc). -> { prog, rest }
function runOf(args) {
  const t = Array.isArray(args) ? args.slice() : String(args || '').replace(/\/Application Support\//g, '/Application_Support/').trim().split(/\s+/);
  return { prog: findProgram(t), rest: t };
}
function findProgram(t) {
  let prog = (t.shift() || '').replace(/^-/, ''); // "-zsh": a login shell
  for (let hops = 0; hops < 3; hops++) {
    const base = path.posix.basename(prog).toLowerCase();
    const verb = Object.hasOwn(RUNNERS, base) ? RUNNERS[base] : null;
    if (!verb && !INTERP.test(base)) return prog;
    const python = /^py/.test(base);
    const takesValue = TAKES_VALUE[verb ? 'runner' : base === 'env' ? 'env' : python ? 'python' : /sh$/.test(base) ? 'shell' : 'other'];
    let needsVerb = !!verb && !verb.test('');
    let next = null;
    while (t.length) {
      const a = t.shift();
      if (python && a === '-m') { next = t.shift() || null; break; }
      // Code on the command line; what it starts is a process of its own.
      if (!verb && (/^-[a-z]*c$/.test(a) || /^(-e|-p|-pe|--eval|--print)$/.test(a))) return null;
      if (takesValue.test(a)) { t.shift(); continue; }
      if (a.startsWith('-') || (base === 'env' && /^\w+=/.test(a))) continue;
      if (verb && verb.test(a)) { needsVerb = false; continue; } // "uv tool run x"
      if (!verb && /^(bun|deno)$/.test(base) && /^(run|x)$/.test(a)) continue;
      next = a;
      break;
    }
    if (!next || needsVerb) return null;
    if (base !== 'env') return next;
    prog = next;
  }
  return null;
}

// How the agent on that line was started (public/agent-start.js).
function startOfProcess(id, args) { return startOf(id, runOf(args).rest, { lossy: !Array.isArray(args) }); }

// Is it the agent, there to be talked to? Not one that prints and ends.
function isAgentProgram(id, args) {
  const prog = programOf(args);
  if (Object.hasOwn(PACKAGES, id)) {
    if (!prog) return false;
    return (path.posix.basename(prog).replace(/\.(exe|cmd)$/i, '') === id
      || PACKAGES[id].some((pkg) => prog === pkg || prog.startsWith(`${pkg}@`) || prog.includes(`/${pkg}/`))
      || (id === 'claude' && /\/claude\/versions\/[\w.-]+$/.test(prog)) // the native installer's binary
      || (id === 'copilot' && prog.includes('/.copilot/pkg/')))
      && startOfProcess(id, args) !== 'once';
  }
  const c = customs().find((x) => x.id === id);
  if (!c || !c.proc) return false;
  // A /regex/ in the config is matched against the whole line, as written.
  return c.procIsRegex ? c.proc.test(Array.isArray(args) ? args.join(' ') : args) : !!prog && c.proc.test(prog);
}

// The process list, off the event loop, at most once a second. -> rows, or
// null where it can't be read (Windows, no ps). -ww: without a terminal, macOS
// cuts each line to 79 columns otherwise.
let psCache = { at: 0, rows: null };
let psRunning = null;
function processRows(now = Date.now()) {
  if (process.platform === 'win32') return Promise.resolve(null);
  if (psCache.rows && now - psCache.at < 1000) return Promise.resolve(psCache.rows);
  if (!psRunning) {
    psRunning = new Promise((resolve) => {
      execFile('ps', ['-wwAo', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 16 << 20 }, (err, raw) => {
        psRunning = null;
        if (err) return resolve(null);
        psCache = { at: Date.now(), rows: parsePs(raw) };
        resolve(psCache.rows);
      });
    });
  }
  return psRunning;
}
function parsePs(raw) {
  const rows = [];
  for (const line of String(raw).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: +m[1], ppid: +m[2], args: m[3] });
  }
  return rows;
}

// Asked for every window and every agent each status pass: built once a list.
const kidsCache = new WeakMap();
function childrenOf(rows) {
  let kids = kidsCache.get(rows);
  if (kids) return kids;
  kids = new Map();
  for (const r of rows) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
  kidsCache.set(rows, kids);
  return kids;
}

// The processes of `agent` in the window of `rootPid`, nearest first. rootPid
// may be one itself: `tmux new-window claude` starts no shell.
function* agentProcesses(rootPid, agent, rows) {
  const kids = childrenOf(rows);
  const queue = rows.filter((r) => r.pid === +rootPid);
  if (!queue.length) queue.push(...(kids.get(+rootPid) || []));
  for (let n = 0; queue.length && n < 500; n++) {
    const r = queue.shift();
    if (isAgentProgram(agent, r.args)) yield { pid: r.pid, args: r.args };
    queue.push(...(kids.get(r.pid) || []));
  }
}

// rows: processRows()'s answer.
// -> { pid, args } | null (none), or undefined when it can't be told (no ps,
// Windows, unknown pid).
function findAgentProcess(rootPid, agent, rows) {
  if (!rootPid || !rows || !get(agent)) return undefined;
  for (const p of agentProcesses(rootPid, agent, rows)) return p;
  return null;
}

// Which known agent runs under the pane? -> id | null | undefined (unknown).
function detectAgentProcess(rootPid, rows) {
  if (!rows || !rootPid) return undefined;
  for (const id of allIds()) { if (findAgentProcess(rootPid, id, rows)) return id; }
  return null;
}

// A window record whose agent is no longer running is stale: its bubbles
// would be history. proc: findAgentProcess()'s answer (undefined = can't
// tell -> trust the record). A launch record is written before the agent
// starts, so it gets a moment; hook and attach records are written while the
// agent runs.
const LAUNCH_GRACE_MS = 20000;
function isStale(rec, proc, now = Date.now()) {
  if (proc !== null) return false;
  return !(rec && rec.launch && now - (rec.ts || 0) < LAUNCH_GRACE_MS);
}

// An agent started before Uptelier's hook could tell its session, or without
// it (typed at a prompt on the desktop, a window from an older version): where
// the agent itself says which session its process is in, record that. Also
// when it has moved on since (/clear in one that has no hook).
// pids: the window's processes, where there is no tree to walk (Windows).
function linkRunning(files, { rootPid, rows, pids } = {}, env = process.env) {
  if (env.UPTELIER_CHAT_TRANSCRIPT === '0' || !files || !files.length) return false;
  const have = readRecord(files, env);
  const ids = IDS.filter((id) => AGENTS[id].running);
  if (have && ids.includes(have.agent)) ids.sort((a, b) => (b === have.agent) - (a === have.agent));
  for (const agent of ids) {
    const procs = rows && rootPid ? agentProcesses(rootPid, agent, rows) : (pids || []).map((pid) => ({ pid }));
    for (const p of procs) {
      const s = AGENTS[agent].running(p.pid, env);
      if (!s) continue;
      const rec = have && have.agent === agent ? have.rec : null;
      if (rec && rec.session_id === s.id) return false;
      // Whichever was written last knows best.
      if (rec && rec.session_id && (rec.ts || 0) > s.at) return false;
      return writeRecord(files, { agent, session_id: s.id, transcript_path: s.path, cwd: s.cwd, attached: true }, env);
    }
  }
  return false;
}

// What the agent in a window calls its session. The nearest process with a
// session is the window's own, named or not: one further down is something it
// started. Without a tree there is no nearest: the first that has a name.
// rootPid, rows, pids: as for linkRunning.
// -> { name, source } | null
function sessionName(agent, { rootPid, rows, pids } = {}, env = process.env) {
  // A custom agent, or one that wasn't recognised, may be a wrapper around one.
  const ids = Object.hasOwn(AGENTS, agent) ? [agent] : IDS;
  for (const id of ids) {
    if (!AGENTS[id].sessionName) continue;
    const tree = !!(rows && rootPid);
    const procs = tree ? agentProcesses(rootPid, id, rows) : (pids || []).map((pid) => ({ pid }));
    for (const p of procs) {
      const s = AGENTS[id].sessionName(p.pid, env);
      if (s && s.name) return s;
      if (s && tree) return null;
    }
  }
  return null;
}

// What the agent in a window says it is doing: 'busy', 'shell' (its turn is
// over, a command it started is not), 'waiting', 'idle', or '' when it doesn't
// say. The nearest process with a session answers, as for sessionName.
function sessionStatus(agent, { rootPid, rows, pids } = {}, env = process.env) {
  const ids = Object.hasOwn(AGENTS, agent) ? [agent] : IDS;
  for (const id of ids) {
    if (!AGENTS[id].sessionStatus) continue;
    const procs = rows && rootPid ? agentProcesses(rootPid, id, rows) : (pids || []).map((pid) => ({ pid }));
    for (const p of procs) {
      const s = AGENTS[id].sessionStatus(p.pid, env);
      if (s !== null) return s;
    }
  }
  return '';
}

// The last words of an agent whose turn has ended, for a window no hook reports
// for. rootPid, rows, pids: as for linkRunning. -> { text, at } | null
async function lastReply(agent, { rootPid, rows, pids } = {}, env = process.env) {
  const a = Object.hasOwn(AGENTS, agent) ? AGENTS[agent] : null;
  if (!a || !a.lastReply) return null;
  const procs = rows && rootPid ? agentProcesses(rootPid, agent, rows) : (pids || []).map((pid) => ({ pid }));
  for (const p of procs) {
    const r = await a.lastReply(p.pid, env);
    if (r) return r;
  }
  return null;
}

// Does the conversation of a window say that its last turn is over? For agents
// that keep no note of what they do. null: can't say.
function turnOver(agent, files, env = process.env) {
  const a = get(agent);
  if (!a || !a.turnOver) return null;
  const r = readRecord(files, env);
  return r && r.agent === agent && r.map ? a.turnOver(r.map.path) : null;
}

// Working directory of a process (to find a hand-started agent's sessions).
async function processCwd(pid) {
  if (!pid) return null;
  if (process.platform === 'linux') return fs.promises.readlink(`/proc/${pid}/cwd`).catch(() => null);
  if (process.platform !== 'darwin') return null;
  return new Promise((resolve) => {
    execFile('lsof', ['-a', '-d', 'cwd', '-p', String(pid), '-Fn'], { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL' }, (_err, out) => {
      const m = /^n(.+)$/m.exec(out || '');
      resolve(m ? m[1] : null);
    });
  });
}

function sessionCwd(agent, file) {
  const a = get(agent);
  try { return (a && a.sessionCwd && a.sessionCwd(file)) || ''; } catch (_) { return ''; }
}

// Where the agent is at work now, from the end of its transcript: the folder
// it is in, and what its tools touched in this turn and the one before, the
// latest first. For text that belongs to no message, like the screen.
const PLACE_TAIL = 192 * 1024;
async function latestPlace(agent, file) {
  const a = get(agent);
  if (!a || !a.readEvents) return {};
  // Bytes for a JSONL file; the first line there is cut and is passed over.
  // Where messages are counted, the last few hundred.
  const from0 = a.counted ? -1 : Math.max(0, (await fs.promises.stat(file)).size - PLACE_TAIL);
  const { events } = await a.readEvents(file, from0);
  let from = '';
  const near = [];
  let turns = 0;
  const start = sessionCwd(agent, file);
  let here = start;
  const at = events.map((ev) => { here = ev.cwd || here; return here; });
  for (let i = events.length - 1; i >= 0 && turns < 2; i--) {
    const ev = events[i];
    if (ev.k === 'user') turns++;
    if (!from && ev.cwd) from = ev.cwd;
    for (const n of ev.near || []) {
      const p = at[i] && !/^~(?:[\\/]|$)/.test(n) ? path.resolve(at[i], n) : n; // seen from where it was then
      if (near.length < 16 && !near.includes(p)) near.push(p);
    }
  }
  return { from: from || start || undefined, near };
}

function commandList(agent, map, cwd, env = process.env) {
  const a = get(agent);
  if (!a) return [];
  if (agent === 'claude' || a.custom) return a.commandList(map);
  return a.commandList({ ...(map || {}), cwd }, env);
}

module.exports = {
  AGENTS, IDS, get, agentForCommand, readRecord, writeRecord, hookCommand, writeLaunchSettings, launch,
  customs, allIds,
  processRows, programOf, takenSessions, findAgentProcess, detectAgentProcess, linkRunning, sessionName, sessionStatus, lastReply, turnOver, screenAgentOf, startOfProcess, isStale, parsePs, processCwd, commandList, sessionCwd, latestPlace, LAUNCH_GRACE_MS,
};
