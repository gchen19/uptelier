'use strict';

// The code of a sign-in page, sent from the card on the phone (#197) into the
// program that asks for it, with Enter.
//
// In a shell that line would run as a command, in an agent it would be a
// message, and it is a secret. The page has looked at the screen, but that was
// a moment ago and somewhere else. So it is decided here, right before it is
// typed, from what runs in the window and what its text says now. In doubt it is
// not sent: the terminal itself is still there to paste it into.
//
// What remains:
//   - A shell on another machine or in a container (ssh, docker exec, tmux in the
//     window) is no process of this window. There only the text can tell, so
//     the question must be the last thing on the screen: a prompt under it, also
//     one that nobody knows, is a no.
//   - The program can end between the look and the Enter: some milliseconds in
//     tmux, about a quarter of a second in hearthd, which waits before it.
//   - One that prints the question and reads nothing (`tail -f` of a file with
//     such a line): what is typed waits in the terminal for whoever reads next.
//     That is why only one word of harmless characters is sent at all.
//   - A program that hands what is typed to a shell in a way that is not seen
//     here: "bash <(cat)", "bash < <(cat)", a fifo that `cat` fills.
//   - A shell under a name that nobody knows: on Linux a renamed copy of its file
//     ("cp /bin/bash x; ./x"), on macOS any other name ("exec -a x bash").
//   - An agent that draws its message box without lines looks like its own
//     sign-in page there.
//   - The other way round: a script that came through a pipe and asks with its own
//     `read </dev/tty` ("curl ... | bash") looks like a shell that reads commands,
//     and is refused. The answer says that the terminal itself takes the code.
//   - Windows says which program is in front only where it can be told
//     (pane-state.js), and nothing about a shell inside another program.

const fs = require('fs');
const { execFile } = require('child_process');
const { paneState, isPromptShell, parseStat, progName, SHELL_RE } = require('./pane-state');
const agents = require('./agents');
const { asksCode, atMessageBox, isOver, findSignins } = require('../public/signin-detect.js');
const { takesCode } = require('../public/signin.js');

const BACK_ROWS = 60;  // rows above the screen: a phone's has few with the keyboard up
const MAX_TEXT = 200 * 1024;
const NEAR_END = 15;   // as asksCode()
const MAX_BUSY = 50;

// Claude's "code#state", the base64 of `aws login --remote`, Google's "4/0A...".
// No spaces, quotes or anything else that means something to a shell in front of
// or between words. The first one can be "-" or "_" (random base64url), but
// nothing that begins a path or that a shell puts something else for.
const CODE = /^(?=[-_]*[A-Za-z0-9])[A-Za-z0-9_-][A-Za-z0-9._~+/=#%-]{3,4095}$/;
const looksLikeCode = (text) => typeof text === 'string' && text.length <= 4096 && CODE.test(text);

// --- what runs in front -----------------------------------------------------------

// Every process that has a terminal: { pid, ppid, pgid, tpgid, tty, args, exe, piped }.
// args: its words, or on macOS the line of `ps`. exe: the name of the
// file that runs, '' where that can't be seen (macOS, another user's). piped: its
// input is known to be no terminal. null where the system can't be asked.
async function processes(platform = process.platform) {
  if (platform === 'linux') {
    let all;
    try { all = await fs.promises.readdir('/proc'); } catch (_) { return null; }
    const read = (pid, what) => fs.promises.readFile(`/proc/${pid}/${what}`, 'utf8').catch(() => '');
    const rows = await Promise.all(all.filter((p) => /^\d+$/.test(p)).map(async (pid) => {
      const st = parseStat(await read(pid, 'stat'));
      if (!st) return null;
      const row = { pid: +pid, ppid: st.ppid, pgid: st.pgrp, tpgid: st.tpgid, tty: st.tty || null, args: [], exe: '', piped: false };
      if (!st.tty) return row; // (kept: one with a terminal can be under it)
      row.args = (await read(pid, 'cmdline')).replace(/\0+$/, '').split('\0');
      // Another user's (sudo) can't be looked into, and counts as reading.
      const link = await fs.promises.readlink(`/proc/${pid}/exe`).catch(() => '');
      row.exe = link.replace(/ \(deleted\)$/, '').split('/').pop(); // (updated since it was started)
      const input = await fs.promises.readlink(`/proc/${pid}/fd/0`).catch(() => '');
      row.piped = !!input && !/^\/dev\/(?:pts\/|tty|console)/.test(input);
      return row;
    }));
    return rows.filter(Boolean);
  }
  if (platform !== 'darwin') return null;
  const raw = await new Promise((resolve) => {
    execFile('ps', ['-wwAo', 'pid=,ppid=,pgid=,tpgid=,tty=,args='], { encoding: 'utf8', timeout: 3000, maxBuffer: 16 << 20 }, (err, out) => resolve(err ? null : out));
  });
  return raw === null ? null : fromPs(raw);
}
function fromPs(raw) {
  return String(raw).split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*)$/.exec(l)).filter(Boolean)
    .map((m) => ({ pid: +m[1], ppid: +m[2], pgid: +m[3], tpgid: +m[4], tty: /^\?+$|^-$/.test(m[5]) ? null : m[5], args: m[6], exe: '', piped: false }));
}

const words = (args) => (Array.isArray(args) ? args : String(args).trim().split(/\s+/));
const agentOf = (args) => agents.detectAgentProcess(1, [{ pid: 2, ppid: 1, args }]) || agents.screenAgentOf(args);

// A shell by the name it was started with, or by its file ("exec -a other bash").
// pane-state.js knows the plain names; what is a shell there also decides what
// the messages view shows, here only whether a secret is sent.
const isShellName = (name) => {
  const n = String(name || '').toLowerCase().replace(/^r(?=(?:ba|k|z)sh)/, '').replace(/sh[-.]?(?:static|\d).*$/, 'sh');
  return SHELL_RE.test(n) || /^(?:hush|lksh|oksh|osh|yash|ysh)$/.test(n);
};
// These are no script: a shell given one of them reads what is typed.
const TERMINAL = /^\/dev\/(?:tty|console|pts\/\d+)$/;
const STDIN = /^(?:-|\/dev\/(?:stdin|fd\/0)|\/proc\/(?:self|\d+)\/fd\/0)$/;
// Does this process take its input as commands? From where: 'stdin', 'terminal'
// (whatever its stdin is), or null.
function readsCommands(r) {
  let args = words(r.args);
  if (/^(?:busy|toy)box/.test(progName(args[0]) || '')) args = args.slice(1); // "busybox sh"
  else if (!isShellName(progName(args[0])) && isShellName(r.exe)) args = ['sh', ...args.slice(1)];
  if (!isShellName(progName(args[0]))) return null;
  // The words up to the one that says so: "-s" (the rest is for what it reads),
  // or the terminal as its script. "- x.sh" is a script all the same.
  const at = args.findIndex((a, i) => i > 0 && (a === '-' ? i === args.length - 1 : TERMINAL.test(a) || STDIN.test(a) || /^-[a-z]{0,4}s[a-z]{0,4}$/.test(a)));
  if (!isPromptShell(['sh', ...args.slice(1, at < 0 ? undefined : at)])) return null;
  return at > 0 && TERMINAL.test(args[at]) ? 'terminal' : 'stdin';
}

// Who gets what is typed into the window whose first process is `pid`?
// -> { shell: a shell that reads commands, or nobody; agent: id | null }, or
// null where that can't be told.
//
// pane-state.js calls only the window's own shell a shell. Here one started by
// hand in it is one as well (bash, su, sudo -s, poetry shell). Some of these give
// it a terminal of its own and pass on what is typed (sudo since 1.9.14, script,
// poetry), so it goes on from terminal to terminal.
function reader(rows, pid) {
  const root = rows && rows.find((r) => r.pid === Number(pid));
  if (!root || !root.tty || root.tpgid <= 0) return null;
  const kids = new Map();
  for (const r of rows) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
  const parent = new Map(rows.map((r) => [r.pid, r.ppid]));
  const under = (r, top) => {
    for (let p = parent.get(r.pid), n = 0; p && n < 200; p = parent.get(p), n++) if (p === top.pid) return true;
    return false;
  };
  // A shell whose input is a pipe gets what is typed from a program beside it
  // that reads the terminal ("cat | bash"). Not from what it runs itself
  // ("curl ... | bash", and the installer asks), nor from the script it is in.
  const commands = (r, group) => {
    const from = readsCommands(r);
    if (!from || !r.piped || from === 'terminal') return !!from;
    return group.some((o) => o !== r && !o.piped && !under(o, r) && !under(r, o));
  };
  const seen = new Set();
  const look = (tty, tpgid) => {
    seen.add(tty);
    const group = rows.filter((r) => r.tty === tty && r.pgid === tpgid);
    // The program has just ended, and its shell is about to be back.
    if (!group.length) return { shell: true, agent: null };
    if (group.some((r) => commands(r, group))) return { shell: true, agent: null };
    // An agent reads for itself, whatever it runs in terminals of its own.
    for (const r of group) { const agent = agentOf(r.args); if (agent) return { shell: false, agent }; }
    const inner = new Map();
    const queue = [...group], been = new Set();
    while (queue.length) {
      const r = queue.pop();
      if (been.has(r.pid)) continue;
      been.add(r.pid);
      if (r.tty && r.tpgid > 0 && !seen.has(r.tty)) inner.set(r.tty, r.tpgid);
      queue.push(...(kids.get(r.pid) || []));
    }
    let agent = null;
    for (const [t, g] of inner) {
      const w = seen.has(t) ? null : look(t, g);
      if (w && w.shell) return w;
      agent = agent || (w && w.agent);
    }
    return { shell: false, agent };
  };
  return look(root.tty, root.tpgid);
}

// --- what the text says -----------------------------------------------------------

// Under the question there may be the frame of its field, and a line about keys.
// Everything else is newer than the question: an answer, a prompt.
const FRAME = /[\s|+\u2500-\u259f]/g;
const KEYS = /^\W{0,4}(?:or )?(?:esc|enter|return|ctrl|tab|press)\b/i;
// ">": the field of an agent's sign-in, or inside a frame. By itself it could be a
// prompt. (An agent's message box has one, too: atMessageBox().)
function framed(t, agent) {
  const left = t.replace(FRAME, '');
  return !left || (/^[>❯›]$/.test(left) && (!!agent || /[|\u2500-\u259f]/.test(t)));
}
function asksNow(lines, agent) {
  const text = lines.map((t) => t.trimEnd()).filter((t) => t);
  const from = Math.max(0, text.length - NEAR_END);
  let at = text.length - 1;
  while (at >= from && !asksCode([text[at]])) at--;
  return at >= from && !(agent && atMessageBox(text, at)) && text.slice(at + 1).every((t) => framed(t, agent) || KEYS.test(t));
}
// hearthd gives rows as they are on the screen: on a phone the question takes two.
function joined(rows, cols) {
  if (!(cols > 1)) return rows;
  const out = [];
  let more = false;
  for (const t of rows) {
    const s = t.trimEnd();
    if (more && s) out[out.length - 1] += s; else out.push(s);
    // (A space at the edge isn't there any more.)
    // A field goes on nowhere: the row under it is its frame.
    more = s.length >= cols - 1 && s.length <= cols && !/^[>❯›]?$/.test(s.replace(FRAME, ''));
    if (more) out[out.length - 1] += ' '.repeat(cols - s.length);
  }
  return out;
}
// Does the window's text ask for a code, as its last word?
function asksIn(screen, cols, agent) {
  const rows = String(screen).slice(-MAX_TEXT).replace(/\r/g, '').split('\n').map((t) => t.slice(0, 2000));
  const last = findSignins(rows, cols).pop();
  const over = isOver(rows, cols, { url: last && last.signin.url });
  // (An agent's input box ends as a shell's prompt does.)
  return (!over || !!agent) && [rows, joined(rows, cols)].some((l) => asksCode(l) && asksNow(l, agent));
}

// ----------------------------------------------------------------------------------

const no = (status, code, error) => ({ status, body: { error, code } });
const IN_TERMINAL = 'If it still waits for the code, paste it in the terminal.';

class SigninCode {
  // facts(session, index), capture(session, index), cols(session, index): the
  // window, as the engine sees it. paste(target, text, { submit }). state, table:
  // what runs in it, platform (for the tests).
  constructor({ facts, capture, cols, paste, state = paneState, table = processes, platform = process.platform }) {
    Object.assign(this, { facts, capture, cols, paste, state, table, platform });
    this.busy = new Set();
  }

  // -> { status, body } for the phone. The text is in none of them. Throws what
  // the engine throws.
  async send({ session, index, uid, text, host, submit }) {
    if (typeof uid !== 'string' || !uid || uid.length > 200) return no(400, 'NO_WINDOW', 'uid required');
    if (!looksLikeCode(text)) return no(400, 'NOT_A_CODE', 'This does not look like a sign-in code, so it was not sent. If it really is the code, paste it in the terminal instead.');
    const target = `${session}:${index}`;
    // One at a time: the second would come when the first has been taken, and
    // the program with it.
    if (this.busy.has(target) || this.busy.size >= MAX_BUSY) return no(409, 'BUSY', 'One is being sent already. Look at the terminal.');
    this.busy.add(target);
    try {
      const why = await this._refuse({ session, index, uid, host: typeof host === 'string' ? host.slice(0, 255) : '' });
      if (why) return why;
      await this.paste(target, text, { submit });
      return { status: 200, body: { ok: true } };
    } finally { this.busy.delete(target); }
  }

  async _refuse({ session, index, uid, host }) {
    const same = async () => {
      const f = await this.facts(session, index);
      if (!f) return { why: no(404, 'WINDOW_ENDED', 'That terminal has ended') };
      return f.uid === uid ? { f } : { why: no(409, 'OTHER_WINDOW', 'Another terminal has this number now, so nothing was sent.') };
    };
    const before = await same();
    if (before.why) return before.why;
    const [screen, cols] = await Promise.all([this.capture(session, index), this.cols(session, index)]);
    // What runs is asked last: a program that has ended since the text was read
    // is seen here.
    const { why, f } = await same();
    if (why) return why;
    const [st, rows] = await Promise.all([this.state(f, { quiet: false }), f.pid ? this.table() : null]);
    const who = reader(rows, f.pid);
    const SHELL = 'A shell is in front in this terminal, and it would run the code as a command, so it was not sent. Start the sign-in again.';
    if (st.fg === 'shell') return no(409, 'NOT_ASKED', SHELL);
    // Not the window's own shell: it may be an installer that asks (see above).
    if (who && who.shell) return no(409, 'NOT_ASKED', `${SHELL} If an installer there still waits for the code, paste it in the terminal.`);
    // (Windows never can say; elsewhere `ps` failed or took too long.)
    if (!who && f.pid && this.platform !== 'win32') return no(409, 'NOT_ASKED', 'It can\'t be told now what runs in this terminal, so the code was not sent. Try again, or paste it in the terminal.');
    const agent = (who && who.agent) || st.agent;
    if (agent && !takesCode(agent, host)) return no(409, 'NOT_ASKED', `The agent in this terminal would get the code as a message, so it was not sent. ${IN_TERMINAL}`);
    if (!asksIn(screen, cols, agent)) return no(409, 'NOT_ASKED', `Nothing in this terminal asks for a code now, so it was not sent. ${IN_TERMINAL}`);
    return null;
  }
}

module.exports = { SigninCode, looksLikeCode, processes, fromPs, reader, asksIn, BACK_ROWS };
