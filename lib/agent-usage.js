'use strict';

// How much of its plan each agent has left, for the buttons in the New terminal
// sheet (#189).
//
// The agent's own program is asked, the way it answers other programs: it asks
// its maker with the user's sign-in. Uptelier reads no credentials and talks
// to no service, and no prompt is sent, so asking uses nothing up.
//
//   claude    claude -p /usage         (2.1.200+: see CLAUDE_SINCE)
//   codex     codex app-server         account/rateLimits/read
//   copilot   copilot --headless       account.getQuota
//   agy       agy usage --json         (1.5.22+)
//   opencode  has no plan of its own to ask about: only whether it is installed
//
// Nothing is asked in the background: only when a page wants to know, and not
// again until the answer is a few minutes old.
//
// An answer: { state, left, resets, windows, at }
//   state    ok | nolimit | signin | missing | unknown
//   left     whole percent, of the limit that is reached first
//   resets   when that one starts again (ms), or null
//   windows  every limit: [{ name, left, resets }]

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { dataDir: agyDir } = require('./agents/agy');

const WIN = process.platform === 'win32';
const ASK_MS = 20000;
const SHELL_MS = 8000;
const MAX_OUT = 1 << 20;
const KEEP_MS = { ok: 5 * 60000, nolimit: 30 * 60000, signin: 10000, missing: 10000, unknown: 2 * 60000 };

// ---- what the agents say ----------------------------------------------------

const pct = (n) => Math.max(0, Math.min(100, Math.round(n)));
const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
// ISO text or seconds since 1970 -> ms, or null.
function when(v) {
  const ms = isNum(v) ? v * 1000 : typeof v === 'string' && v ? Date.parse(v) : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

// The limit that is reached first says what is left. `side` ones are for one
// model only and are listed, not counted.
function answer(windows) {
  const all = windows.filter((w) => w && isNum(w.left)).map((w) => ({ ...w, left: pct(w.left) }));
  const main = all.filter((w) => !w.side);
  if (!main.length) return { state: 'unknown' };
  const least = main.reduce((a, b) => (b.left < a.left || (b.left === a.left && (b.resets || 0) > (a.resets || 0)) ? b : a));
  return { state: 'ok', left: least.left, resets: least.resets || null, windows: all.map(({ name, left, resets }) => ({ name, left, resets: resets || null })) };
}

const CLAUDE_WINDOWS = [['five_hour', '5 hours'], ['seven_day', 'week'], ['seven_day_opus', 'week, Opus', true], ['seven_day_sonnet', 'week, Sonnet', true]];
// `saved`: what Claude Code keeps of the last answer (cachedUsageUtilization in
// its .claude.json). It has the times; the printed text is for people.
function readClaude(text, saved, since) {
  const t = String(text || '');
  if (!/using your subscription/i.test(t)) return { state: 'unknown', nosub: true };
  if (saved && saved.utilization && saved.fetchedAtMs >= since) {
    const a = answer(CLAUDE_WINDOWS.map(([k, name, side]) => {
      const w = saved.utilization[k];
      return w && isNum(w.utilization) ? { name, side, left: 100 - w.utilization, resets: when(w.resets_at) } : null;
    }));
    if (a.state === 'ok') return a;
  }
  const rows = [...t.matchAll(/^Current (session|week)(?: \(([^)]*)\))?: (\d+(?:\.\d+)?)% used/gm)];
  return answer(rows.map(([, kind, of, used]) => ({
    name: kind === 'session' ? '5 hours' : of && !/^all /i.test(of) ? `week, ${of.replace(/ only$/i, '')}` : 'week',
    side: !!of && !/^all /i.test(of), left: 100 - Number(used), resets: null,
  })));
}

function span(min) {
  if (!isNum(min) || min <= 0) return 'limit';
  if (min === 10080) return 'week';
  if (min >= 40320 && min <= 44640) return 'month';
  if (min % 1440 === 0) return min === 1440 ? 'day' : `${min / 1440} days`;
  return min >= 60 ? `${Math.round(min / 60)} hours` : `${min} minutes`;
}
function readCodex(msg) {
  if (msg.error) {
    // An API key has no plan ("chatgpt authentication required ...").
    return { state: /^chatgpt authentication required/i.test(msg.error.message || '') ? 'unknown' : /authentication required/i.test(msg.error.message || '') ? 'signin' : 'unknown' };
  }
  const r = (msg.result && msg.result.rateLimits) || {};
  const own = r.individualLimit;
  return answer([
    ...[r.primary, r.secondary].map((w) => w && isNum(w.usedPercent) && { name: span(w.windowDurationMins), left: 100 - w.usedPercent, resets: when(w.resetsAt) }),
    own && own.limit !== 'unlimited' && isNum(own.remainingPercent) ? { name: 'spending', left: own.remainingPercent, resets: when(own.resetsAt) } : null,
  ]);
}

function readCopilot(msg) {
  if (msg.error) return { state: /not authenticated/i.test(msg.error.message || '') ? 'signin' : 'unknown' };
  const q = (msg.result && msg.result.quotaSnapshots) || {};
  const w = q.premium_interactions || q.chat;
  if (!w) return { state: 'unknown' };
  if (w.isUnlimitedEntitlement) return { state: 'nolimit' };
  return answer([isNum(w.remainingPercentage) ? { name: 'month', left: w.remainingPercentage, resets: when(w.resetDate) } : null]);
}

// Groups of models, each with limits of its own. As long as one group has
// something left there is work to be had, so the best one counts.
function readAgy(text) {
  let j = null;
  try { j = JSON.parse(text); } catch (_) { /* not an answer */ }
  if (!j || j.status !== 'SUCCESS') return { state: /(sign|log)(ed)?[ -]?in\b|unauthenticated|authentication/i.test(String(text || '')) ? 'signin' : 'unknown' };
  const groups = ((j.command && j.command.data && j.command.data.groups) || []).map((g) => ({
    of: String(g.name || '').replace(/ models$/i, ''),
    a: answer((g.buckets || []).map((b) => (b && !b.disabled && isNum(b.remaining_fraction)
      ? { name: b.window === 'weekly' ? 'week' : String(b.name || b.window || 'limit').replace(/ (limit )?remaining$/i, ''), left: b.remaining_fraction * 100, resets: when(b.reset_time) } : null))),
  })).filter((g) => g.a.state === 'ok');
  if (!groups.length) return { state: 'unknown' };
  const best = groups.reduce((x, y) => (y.a.left > x.a.left ? y : x)).a;
  return { ...best, windows: groups.flatMap((g) => g.a.windows.map((w) => (groups.length > 1 && g.of ? { ...w, name: `${g.of}, ${w.name}` } : w))) };
}

// ---- asking them ------------------------------------------------------------

// The user's own environment, and whether it is sure to be: { env, sure }.
// "Not installed" is only said when it is. A service starts with a bare PATH, while agents
// are installed in ~/.local/bin, by nvm, by Homebrew: what a new terminal has.
// The shell runs its start-up files as for a terminal; what they print is
// skipped.
function shellEnv(env = process.env) {
  if (WIN) {
    const more = [env.USERPROFILE && path.join(env.USERPROFILE, '.local', 'bin'), env.APPDATA && path.join(env.APPDATA, 'npm')].filter(Boolean);
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
    return Promise.resolve({ env: { ...env, [key]: [env[key], ...more].filter(Boolean).join(';') }, sure: false });
  }
  const shell = env.SHELL && /\/(bash|zsh|fish|ksh)$/.test(env.SHELL) ? env.SHELL : null;
  const fallback = { env: { ...env, PATH: [env.PATH, env.HOME && `${env.HOME}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':') }, sure: false };
  if (!shell) return Promise.resolve(fallback);
  const mark = `__uptelier_${process.pid}__`;
  const script = `'${process.execPath.replace(/'/g, "'\\''")}' -e 'process.stdout.write("${mark}"+JSON.stringify(process.env)+"${mark}")'`;
  return new Promise((resolve) => {
    // TMUX: a profile that opens tmux by itself leaves a shell inside it alone.
    const child = spawn(shell, ['-l', '-i', '-c', script], { cwd: os.homedir(), env: { ...env, TMUX: env.TMUX || 'none', UPTELIER_RUN: '0', TERM: 'dumb' }, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    let out = '', done = false;
    const end = () => {
      if (done) return;
      done = true; clearTimeout(timer); stop(child);
      const m = out.split(mark);
      let got = null;
      try { got = m.length >= 3 ? JSON.parse(m[1]) : null; } catch (_) { /* cut short */ }
      if (!got) return resolve(fallback);
      for (const k of ['TMUX', 'TERM', 'UPTELIER_RUN']) { if (env[k] === undefined) delete got[k]; else got[k] = env[k]; }
      resolve({ env: got, sure: true });
    };
    const timer = setTimeout(end, SHELL_MS);
    child.stdout.on('data', (d) => { if (out.length < MAX_OUT) out += d; if (out.split(mark).length >= 3) end(); });
    child.on('error', end);
    child.on('close', end);
  });
}

// The program's file on the PATH, or null.
function find(name, env, isFile = (f) => { try { return fs.statSync(f).isFile(); } catch (_) { return false; } }) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  for (const d of String((key && env[key]) || '').split(path.delimiter)) {
    if (!d) continue;
    for (const ext of WIN ? ['.exe', '.cmd', '.bat'] : ['']) {
      const f = path.join(d, name + ext);
      if (isFile(f)) return f;
    }
  }
  return null;
}

// It and everything it started.
function stop(child) {
  if (!child.pid || (child.exitCode !== null && WIN)) return;
  if (WIN) { execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {}); return; }
  try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { /* gone */ }
}

// Run it. `talk(send, message)` for the ones that are spoken to: it gets each
// message and returns the answer once it has it. -> { out, code } | the answer
function run(file, args, { env, cwd, ms = ASK_MS, framed = false, hello = null, talk = null }) {
  return new Promise((resolve) => {
    // A .cmd needs cmd.exe. The arguments are ours; none has a quotation mark.
    const viaCmd = WIN && /\.(cmd|bat)$/i.test(file);
    const q = (s) => (/[\s&()^;,=]/.test(s) ? `"${s}"` : s);
    const child = viaCmd
      ? spawn(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${[file, ...args].map(q).join(' ')}"`], { cwd, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ['pipe', 'pipe', 'ignore'] })
      : spawn(file, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], detached: !WIN });
    let buf = Buffer.alloc(0), done = false;
    const end = (v) => { if (done) return; done = true; clearTimeout(timer); stop(child); resolve(v); };
    const timer = setTimeout(() => end({ out: '', code: null, timeout: true }), ms);
    const send = (m) => {
      const s = JSON.stringify(m);
      child.stdin.write(framed ? `Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}` : `${s}\n`);
    };
    const next = () => {
      if (!framed) {
        const i = buf.indexOf(10);
        if (i === -1) return null;
        const s = buf.subarray(0, i).toString(); buf = buf.subarray(i + 1);
        return s;
      }
      const i = buf.indexOf('\r\n\r\n');
      const n = i === -1 ? null : /Content-Length: *(\d+)/i.exec(buf.subarray(0, i).toString('latin1'));
      if (!n || buf.length < i + 4 + Number(n[1])) return null;
      const s = buf.subarray(i + 4, i + 4 + Number(n[1])).toString(); buf = buf.subarray(i + 4 + Number(n[1]));
      return s;
    };
    child.stdin.on('error', () => { /* it ended first */ });
    child.stdout.on('data', (d) => {
      if (buf.length + d.length > MAX_OUT) return end({ out: '', code: null });
      buf = Buffer.concat([buf, d]);
      if (!talk) return;
      for (let s = next(); s !== null && !done; s = next()) {
        let m = null;
        try { m = JSON.parse(s); } catch (_) { continue; }
        const v = m && typeof m === 'object' ? talk(send, m) : null;
        if (v) end(v);
      }
    });
    child.on('error', () => end({ out: '', code: null }));
    child.on('close', (code) => end({ out: buf.toString(), code }));
    if (talk) hello(send); else child.stdin.end();
  });
}

const AGY_SINCE = [1, 5, 22];
// From this version on `claude -p /usage` prints the plan's limits. One from
// 2025 sent it to the model as a prompt; those in between don't know it.
const CLAUDE_SINCE = [2, 1, 200];
const atLeast = (text, want) => {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''));
  if (!m) return false;
  for (let i = 0; i < 3; i++) if (Number(m[i + 1]) !== want[i]) return Number(m[i + 1]) > want[i];
  return true;
};

const ASK = {
  async claude(file, o) {
    if (!atLeast((await run(file, ['--version'], o)).out, CLAUDE_SINCE)) return { state: 'unknown' };
    const since = Date.now();
    // Without the user's hooks (they would run each time), MCP servers, and
    // without leaving a conversation behind.
    const settings = path.join(o.cwd, 'claude-usage-settings.json');
    fs.writeFileSync(settings, '{"disableAllHooks":true}\n', { mode: 0o600 });
    const { out } = await run(file, ['--no-session-persistence', '--strict-mcp-config', '--settings', settings, '-p', '/usage'], o);
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(path.join(o.env.CLAUDE_CONFIG_DIR || o.env.HOME || os.homedir(), '.claude.json'), 'utf8')).cachedUsageUtilization; } catch (_) { /* the text will do */ }
    const a = readClaude(out, saved, since - 5 * 60000);
    if (!a.nosub) return a;
    let who = null;
    try { who = JSON.parse((await run(file, ['auth', 'status', '--json'], o)).out); } catch (_) { /* older */ }
    return { state: who && who.loggedIn === false ? 'signin' : 'unknown' };
  },
  codex(file, o) {
    return run(file, ['app-server'], {
      ...o,
      hello: (send) => send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'uptelier', title: 'Uptelier', version: '1' } } }),
      talk: (send, m) => {
        if (m.id === 0) { send({ method: 'initialized' }); send({ id: 1, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } }); }
        return m.id === 1 ? readCodex(m) : null;
      },
    });
  },
  copilot(file, o) {
    return run(file, ['--headless', '--stdio', '--no-auto-update'], {
      ...o, framed: true,
      hello: (send) => send({ jsonrpc: '2.0', id: 1, method: 'account.getQuota', params: {} }),
      talk: (send, m) => (m.id === 1 && !m.method ? readCopilot(m) : null),
    });
  },
  // Not one that was never used here: it isn't signed in, and might open the
  // sign-in page on the computer's screen.
  async agy(file, o) {
    let used = false;
    try { used = fs.readdirSync(path.join(agyDir(o.env), 'conversations')).length > 0; } catch (_) { /* never */ }
    if (!used || !atLeast((await run(file, ['--version'], o)).out, AGY_SINCE)) return { state: 'unknown' };
    return readAgy((await run(file, ['usage', '--json'], o)).out);
  },
  opencode: async () => ({ state: 'unknown' }),
};

// ---- the answers, kept ------------------------------------------------------

class AgentUsage {
  // dir: a folder of Uptelier's own to run them in.
  constructor({ dir, env = process.env, ask = ASK, now = Date.now, getEnv = shellEnv }) {
    Object.assign(this, { dir, env, ask, now, getEnv });
    this.known = new Map(); // command -> { a, at }
    this.asking = new Map();
    this.envAt = 0;
    this.userEnv = null;
  }

  // The agent a button's command starts, or null when it can't be asked: one
  // with something in front (an environment of its own, a wrapper) may well use
  // another account.
  agentOf(cmd) {
    const word = String(cmd || '').trim().split(/\s+/)[0];
    return Object.prototype.hasOwnProperty.call(this.ask, word) ? word : null;
  }

  async environment() {
    if (!this.userEnv || this.now() - this.envAt > 10 * 60000) {
      this.envAt = this.now();
      this.userEnv = this.getEnv(this.env).then(({ env, sure }) => {
        const out = { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: '1', DISABLE_AUTOUPDATER: '1', NO_COLOR: '1' };
        for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'UPTEL_WINDOW', 'HEARTH_WINDOW', 'TMUX', 'TMUX_PANE']) delete out[k];
        return { env: out, sure };
      });
    }
    return this.userEnv;
  }

  async read(agent) {
    const { env, sure } = await this.environment();
    const file = find(agent, env);
    if (!file) { this.envAt = 0; return { state: sure ? 'missing' : 'unknown' }; } // (looks again: it may be installed meanwhile)
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const a = await this.ask[agent](file, { env, cwd: this.dir });
    return a && a.state ? a : { state: 'unknown' };
  }

  // A limit that has started again since is no longer what it was.
  fresh(k) {
    if (!k) return false;
    const t = this.now();
    return t - k.at < (KEEP_MS[k.a.state] || 0) && !(k.a.windows || []).some((w) => w.resets && w.resets <= t && w.resets > k.at);
  }

  // What is known now, and whether more is on its way. tools: [{ id, cmd }]
  get(tools) {
    const usage = {};
    let pending = false;
    for (const t of tools) {
      const agent = this.agentOf(t.cmd);
      if (!agent) continue;
      const k = this.known.get(agent);
      if (!this.fresh(k)) {
        pending = true;
        if (!this.asking.has(agent)) {
          this.asking.set(agent, this.read(agent).catch(() => ({ state: 'unknown' })).then((a) => {
            this.known.set(agent, { a, at: this.now() });
            this.asking.delete(agent);
          }));
        }
      }
      if (k && !(k.a.windows || []).some((w) => w.resets && w.resets <= this.now())) usage[t.id] = { ...k.a, at: k.at };
    }
    return { usage, pending };
  }
}

module.exports = { AgentUsage, readClaude, readCodex, readCopilot, readAgy, answer, atLeast, find, shellEnv, run, ASK, KEEP_MS };
