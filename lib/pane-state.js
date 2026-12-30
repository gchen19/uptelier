// What runs in a window someone has open: is the shell at its prompt, does the
// program use the alternate screen, is it asking for a password. Sent to the
// page as {type:'pane'} (lib/native-term.js), so it doesn't have to guess any
// of it from the screen.
//
// The engine says which process and tty belong to the window (`paneFacts` on
// the attach object); this file reads the rest from the OS:
//   Linux    /proc, no process started
//   macOS    one `ps` for the tty
//   Windows  the engine says whether the shell is at its prompt, where its
//            shell tells (lib/hearthd/foreground.js); which program runs is
//            not known cheaply, and the page falls back to the screen
// On Linux there is also an id of what is in front (`front`): every program that
// the shell starts has another one, also the same program started again. It is
// for comparing only, and left out where it isn't known.
// Echo is a tty setting that only `stty` can read from here, so it is asked
// only when the output has gone quiet, which is when a program waits.
//
// PaneWatcher decides when to look: shortly after output or input, a few times
// a second at most, and slowly while nothing moves. It never runs for a
// window nobody has open.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { winProcs } = require('./win-procs');

const SHELL_RE = /^(?:sh|bash|dash|ash|zsh|fish|ksh|mksh|csh|tcsh|nu|xonsh|elvish|pwsh|powershell|cmd)$/;

const EMPTY = { alt: null, fg: null, cmd: null, agent: null, start: null, noEcho: null, copyMode: false, uid: null };

// "-bash", "/usr/bin/vim", "C:\\x\\cmd.exe" -> bash, vim, cmd
function progName(arg0) {
  const base = String(arg0 || '').split(/[\\/]/).pop().replace(/^-/, '').replace(/\.exe$/i, '');
  // A program can set its title: "nginx: master process", "claude --foo".
  return base.split(/[\s:]/)[0] || null;
}

// Is this command line a shell reading commands from its user? One running a
// script (`bash x.sh`, `sh -c ...`) is a program like any other.
const VALUE_OPTS = new Set(['--rcfile', '--init-file', '-o', '+o', '-O', '+O']);
function isPromptShell(argv) {
  if (!argv || !argv.length || !SHELL_RE.test((progName(argv[0]) || '').toLowerCase())) return false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_OPTS.has(a)) { i++; continue; }
    if (!/^[-+]/.test(a) || a === '-') return false;
    if (/^-[a-z]{0,4}c[a-z]{0,4}$/.test(a)) return false; // -c, -lc, -ic
  }
  return true;
}

// The agent a command line belongs to, by the same patterns the status uses,
// and how it was started: 'pick', 'continue', 'prompt', or null for nothing
// special (public/agent-start.js). One that only prints (claude -p) is a
// program like any other. args: a line, or its words where they are known.
// -> { agent, start }
function agentOf(args) {
  if (!args || !args.length) return { agent: null, start: null };
  const A = require('./agents');
  const agent = A.detectAgentProcess(1, [{ pid: 2, ppid: 1, args }]) || A.screenAgentOf(args);
  return { agent, start: (agent && A.startOfProcess(agent, args)) || null };
}

// /proc/<pid>/stat. The name is in parentheses and may contain anything.
function parseStat(raw) {
  const s = String(raw);
  const end = s.lastIndexOf(')');
  if (end < 0) return null;
  const f = s.slice(end + 2).split(' ');
  // f[0] is field 3 (state): ppid 4, pgrp 5, session 6, tty_nr 7, tpgid 8, starttime 22
  return { ppid: +f[1], pgrp: +f[2], tty: +f[4], tpgid: +f[5], start: f[19] || null };
}

// A Unix98 pty's device number -> its path; null for anything else.
function ptsPath(ttyNr) {
  const major = (ttyNr >> 8) & 0xfff;
  const minor = (ttyNr & 0xff) | ((ttyNr >>> 12) & 0xfff00);
  return major >= 136 && major <= 143 ? `/dev/pts/${(major - 136) * 256 + minor}` : null;
}

// `stty -a`: a password prompt has echo off while the terminal still edits
// whole lines. A line editor or a full-screen program (raw mode) is neither.
function parseStty(out) {
  const flag = (n) => { const m = new RegExp(`(?:^|[\\s;])(-?)${n}(?=[\\s;]|$)`).exec(out); return m ? m[1] !== '-' : null; };
  const canon = flag('icanon');
  const echo = flag('echo');
  return canon === null || echo === null ? null : canon && !echo;
}

const run = (bin, args, timeout = 3000) => new Promise((resolve) => {
  execFile(bin, args, { encoding: 'utf8', timeout, maxBuffer: 4 << 20 }, (err, out) => resolve(err ? null : out));
});

async function ttyNoEcho(tty) {
  if (!tty) return null;
  const out = await run('stty', [process.platform === 'linux' ? '-F' : '-f', tty, '-a']);
  return out === null ? null : parseStty(out);
}

const readProc = (pid, what) => fs.promises.readFile(`/proc/${pid}/${what}`, 'utf8').catch(() => null);
const argvOf = (raw) => (raw ? raw.replace(/\0+$/, '').split('\0') : null);

// The processes under `pid` in process group `pgrp`, nearest first.
async function groupArgs(pid, pgrp, limit = 40) {
  const out = [];
  const queue = [pid];
  for (let n = 0; queue.length && n < limit; n++) {
    const p = queue.shift();
    const kids = (await readProc(p, `task/${p}/children`) || '').split(' ').filter(Boolean).map(Number);
    for (const k of kids) {
      const st = parseStat(await readProc(k, 'stat') || '');
      if (st && st.pgrp === pgrp) { const a = argvOf(await readProc(k, 'cmdline')); if (a && a[0]) out.push(a); }
      queue.push(k);
    }
  }
  return out;
}

// An id of the job in front: its process group, and when that was started, as
// numbers come again. A job goes on after its first process has ended
// (`true | sleep 9`): where that was not seen here before, "<group>.?". The page
// takes it for the same as one with that group (public/signin.js sameJob).
function frontId(pgrp, lead, memo) {
  if (lead && lead.start) memo.front = { pgrp, id: `${pgrp}.${lead.start}` };
  else if (!memo.front || memo.front.pgrp !== pgrp) memo.front = { pgrp, id: `${pgrp}.?` };
  return memo.front.id;
}

// { fg, cmd, agent, start, front, tty } of the window whose first process is
// `pid`. memo: an object kept between calls, so an unchanged foreground costs
// three small reads.
async function foregroundLinux(pid, memo = {}) {
  const st = parseStat(await readProc(pid, 'stat') || '');
  if (!st) return { fg: null, cmd: null, agent: null, start: null, tty: null };
  const tty = ptsPath(st.tty);
  if (st.tpgid <= 0) return { fg: null, cmd: null, agent: null, start: null, tty };
  const raw = await readProc(st.tpgid, 'cmdline');
  const front = frontId(st.tpgid, st.tpgid === pid ? st : parseStat(await readProc(st.tpgid, 'stat') || ''), memo);
  const key = `${st.tpgid} ${raw}`;
  const now = Date.now();
  if (memo.key !== key) { memo.key = key; memo.since = now; memo.val = null; }
  // A wrapper script starts the real agent a moment later, or much later, and
  // goes on when that ends: keep looking for a while, then now and then.
  if (memo.val && (memo.val.agent || now - memo.since > 5000) && now - memo.looked < 5000) return { ...memo.val, front, tty };
  memo.looked = now;
  let argv = argvOf(raw);
  let val;
  if (st.tpgid === st.pgrp && isPromptShell(argv)) {
    val = { fg: 'shell', cmd: progName(argv[0]), agent: null, start: null };
  } else {
    let of = agentOf(argv && argv[0] ? argv : null);
    if (!of.agent || !argv || !argv[0]) {
      const group = await groupArgs(pid, st.tpgid);
      // `a | b` whose first program is done: the group lives on without a leader.
      if ((!argv || !argv[0]) && group.length) argv = group[0];
      for (const a of group) { if (of.agent) break; of = agentOf(a); }
    }
    val = { fg: 'program', cmd: argv && argv[0] ? progName(argv[0]) : null, ...of };
  }
  memo.val = val;
  return { ...val, front, tty };
}

// Rows of `ps -o pid=,pgid=,tpgid=,args=` for one tty.
function foregroundFromPs(raw, pid) {
  const rows = String(raw || '').split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(.*)$/.exec(l)).filter(Boolean)
    .map((m) => ({ pid: +m[1], pgid: +m[2], tpgid: +m[3], args: m[4] }));
  const root = rows.find((r) => r.pid === Number(pid));
  if (!root || root.tpgid <= 0) return { fg: null, cmd: null, agent: null, start: null };
  const group = rows.filter((r) => r.pgid === root.tpgid);
  const lead = group.find((r) => r.pid === root.tpgid) || group[0];
  if (!lead) return { fg: 'program', cmd: null, agent: null, start: null };
  const cmd = progName(lead.args.split(' ')[0]);
  if (root.pgid === root.tpgid && isPromptShell(root.args.split(' '))) return { fg: 'shell', cmd, agent: null, start: null };
  let of = null;
  for (const r of [lead, ...group]) { of = agentOf(r.args); if (of.agent) break; }
  return { fg: 'program', cmd, ...of };
}

async function foregroundPs(pid, tty, memo) {
  if (!tty) {
    if (!memo.tty) {
      const t = (await run('ps', ['-o', 'tty=', '-p', String(pid)]) || '').trim();
      if (t && !/^\?/.test(t)) memo.tty = t.startsWith('/dev/') ? t : `/dev/${t}`;
    }
    tty = memo.tty;
  }
  if (!tty) return { fg: null, cmd: null, agent: null, start: null, tty: null };
  const out = await run('ps', ['-t', tty.replace(/^\/dev\//, ''), '-o', 'pid=,pgid=,tpgid=,args=']);
  return { ...foregroundFromPs(out, pid), tty };
}

// Windows: which program the processes on the console are. rows: win-procs.js.
// { cmd, agent, start }, all null while it is not known, and for a shell in the
// shell: what runs in that one next would not be noticed.
function programOfRows(rows, shellPid) {
  const out = { cmd: null, agent: null, start: null };
  if (!rows || !rows.length) return out;
  const have = new Set(rows.map((r) => r.pid));
  // From the shell down: a program before what it starts.
  const order = [];
  const add = (r) => { if (order.includes(r)) return; order.push(r); rows.filter((x) => x.ppid === r.pid).forEach(add); };
  rows.filter((r) => r.ppid === shellPid).forEach(add);
  rows.filter((r) => !have.has(r.ppid)).forEach(add);
  rows.forEach(add);
  for (const r of order) { Object.assign(out, agentOf(r.args)); if (out.agent) break; }
  const main = order.find((r) => !SHELL_RE.test((progName(r.args.split(' ')[0]) || '').toLowerCase()));
  if (main) out.cmd = progName(main.args.split(' ')[0]);
  return out;
}

// All a page is told about a window. facts, from the engine:
//   { alt, copyMode, uid, pid?, tty?, command?, fg?, pids?, run? }
// command: the foreground program's name, where the engine is all there is to
// ask (tmux inside WSL). quiet: the output has stopped, so echo is worth a look.
async function paneState(facts, { memo = {}, quiet = true, platform = process.platform, procs = winProcs } = {}) {
  const out = { ...EMPTY, alt: facts.alt == null ? null : !!facts.alt, copyMode: !!facts.copyMode, uid: facts.uid || null };
  if (facts.command) {
    const cmd = progName(facts.command);
    out.cmd = cmd;
    out.fg = SHELL_RE.test(String(cmd).toLowerCase()) ? 'shell' : 'program';
    if (out.fg === 'program') out.agent = agentOf(cmd).agent; // (only its name is known, not how it was started)
    return out;
  }
  if (platform === 'win32' || !facts.pid) {
    // Only a program draws on the alternate screen; otherwise it can't be told.
    out.fg = out.alt ? 'program' : facts.fg || null;
    if (out.fg === 'program' && facts.pids && facts.pids.length) Object.assign(out, programOfRows(procs.rows(facts.uid, facts.run, facts.pids), facts.pid));
    return out;
  }
  const f = platform === 'linux' ? await foregroundLinux(facts.pid, memo) : await foregroundPs(facts.pid, facts.tty, memo);
  Object.assign(out, { fg: f.fg, cmd: f.cmd, agent: f.agent, start: f.start });
  if (f.front) out.front = f.front;
  // Agents keep the terminal raw. Otherwise look when the output stops, and
  // keep looking while echo is off: what follows a password must not count as one.
  if (f.agent) memo.noEcho = false;
  else if (quiet || memo.noEcho || memo.noEcho === undefined) memo.noEcho = await ttyNoEcho(facts.tty || f.tty);
  out.noEcho = memo.noEcho === undefined ? null : memo.noEcho;
  return out;
}

// Follows ?1049/?1047/?47 through a raw output stream (the native engine,
// where the page gets the program's own bytes).
class AltTracker {
  constructor() { this.alt = null; this.tail = ''; }

  feed(chunk) {
    const s = this.tail + chunk;
    const re = /\x1b(?:\[\?([\d;]*)([hl])|c)/g;
    let m;
    while ((m = re.exec(s))) {
      if (!m[2]) this.alt = false; // full reset
      else if (m[1].split(';').some((n) => n === '1049' || n === '1047' || n === '47')) this.alt = m[2] === 'h';
    }
    const t = /\x1b(?:\[(?:\?[\d;]{0,40})?)?$/.exec(s);
    this.tail = t ? t[0] : '';
  }
}

const SOON_MS = 80;      // after the first output, let it finish
const QUIET_MS = 60;     // no output for this long counts as stopped
const SETTLE_MS = 600;   // once more, for what started without printing

// read({ quiet }) -> Promise<state | null>. onChange(state) runs on the first
// answer and whenever one differs.
class PaneWatcher {
  constructor({ read, onChange, minGapMs = 250, idleMs = 2000 }) {
    this.read = read;
    this.onChange = onChange;
    this.minGapMs = minGapMs;
    this.idleMs = idleMs;
    this.last = null;      // JSON of what was reported
    this.lastPoke = 0;
    this.lastRun = 0;
    this.soon = false;
    this.busy = false;
    this.paused = false;
    this.stopped = false;
    this.timer = null;
  }

  // Output arrived, or the user did something.
  poke() {
    this.lastPoke = Date.now();
    if (this.soon || this.busy || this.paused || this.stopped) return;
    this._at(Math.max(this.lastPoke + SOON_MS, this.lastRun + this.minGapMs), true);
  }

  // Report the next answer even if it is the same as the last one.
  again() { this.last = null; this.poke(); }

  // Nobody is looking (the page is in the background).
  pause() { this.paused = true; this.soon = false; clearTimeout(this.timer); }

  resume() { if (!this.paused) return; this.paused = false; this.poke(); }

  stop() { this.stopped = true; clearTimeout(this.timer); }

  _at(when, soon) {
    clearTimeout(this.timer);
    this.soon = soon;
    this.timer = setTimeout(() => this._run(), Math.max(0, when - Date.now()));
    if (this.timer.unref) this.timer.unref();
  }

  async _run() {
    this.soon = false;
    this.busy = true;
    const start = Date.now();
    this.lastRun = start;
    let state = null;
    try { state = await this.read({ quiet: start - this.lastPoke >= QUIET_MS }); } catch (_) { /* ask again later */ }
    this.busy = false;
    if (this.stopped) return;
    if (state) {
      const s = JSON.stringify(state);
      if (s !== this.last) { this.last = s; this.onChange(state); }
    }
    if (this.paused || this.stopped) return;
    const now = Date.now();
    if (this.lastPoke > start - QUIET_MS) this._at(Math.max(this.lastPoke + SOON_MS, start + this.minGapMs), true);
    else if (start < this.lastPoke + SETTLE_MS) this._at(this.lastPoke + SETTLE_MS, false);
    else this._at(now + this.idleMs, false);
  }
}

module.exports = {
  PaneWatcher, AltTracker, paneState, progName, isPromptShell, parseStat, ptsPath, parseStty, foregroundFromPs, SHELL_RE,
};
