'use strict';

// Is the shell of a window at its prompt, or does a program run in it? Linux
// and macOS know (the terminal's foreground process group, lib/pane-state.js).
// Windows has no such thing, and guessing it from the screen goes wrong: an
// agent's "> " looks like the end of a prompt that wrapped on a phone.
//
// But the shell tells us each time it prompts (promptHook in cwd.js), and
// programs that run in the window share its console, whose processes Windows
// lists. So: after a prompt the shell is in front, until Enter; from then on
// it depends on whether something else has joined the console.

const { fork } = require('child_process');

const LOOK_GAP_MS = 500;
const LIST_TIMEOUT_MS = 3000;
const SETTLE_MS = 1500; // a line typed ahead has started by then
// What a program is started through comes first (npm, a .cmd file), so its
// processes are counted a few more times. And again after a line, Ctrl-C or
// Ctrl-D typed into it: it may be a shell itself, which says nothing of what it
// starts, or of its end.
const AGAIN_MS = [1500, 4000, 10000];
const SURE_MS = 15000; // and if nothing has by then, it went elsewhere

// The processes of the console `pid` is on, or null. One short-lived process
// per call: a process can be on one console only, so it can't be the daemon.
function consolePids(pid) {
  return new Promise((resolve) => {
    let child;
    try {
      child = fork(require.resolve('node-pty/lib/conpty_console_list_agent'), [String(pid)], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] });
    } catch (_) { resolve(null); return; }
    const done = (v) => { clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => { child.kill(); done(null); }, LIST_TIMEOUT_MS);
    // It is on that console itself while it looks.
    child.on('message', (m) => done(m && Array.isArray(m.consoleProcessList) ? m.consoleProcessList.filter((p) => p !== child.pid) : null));
    child.on('error', () => done(null));
    child.on('exit', () => done(null));
  });
}

class Foreground {
  constructor({ pid, list = consolePids, settleMs = SETTLE_MS, sureMs = SURE_MS, againMs = AGAIN_MS }) {
    this.pid = pid;
    this.list = list;
    this.settleMs = settleMs;
    this.sureMs = sureMs;
    this.againMs = againMs;
    this.prompts = 0;     // seen so far; 0: this shell doesn't say, nothing is known
    this.promptAt = 0;
    this.at = false;      // surely at a prompt
    this.enteredAt = 0;
    this.ahead = false;   // Enter was typed while it was not
    this.program = false;
    this.pids = [];       // its processes, as last counted
    this.counts = 0;      // times they were
    // What is on the console when nothing runs. Git Bash is two processes:
    // counted at the first prompt nobody has typed at (seen: it was).
    this.own = new Set([pid]);
    this.seen = false;
    this.lookedAt = 0;
    this.blind = false;   // the last look failed
    this.looking = null;
  }

  // The shell has printed its prompt.
  prompted() {
    const n = ++this.prompts;
    this.promptAt = Date.now();
    this.program = false;
    this.pids = [];
    this.at = !this.ahead;
    if (this.ahead) {
      // What was typed meanwhile may be a line that runs now, or went to the
      // program that has ended.
      this.ahead = false;
      this.lookedAt = 0;
      const t = setTimeout(() => { if (this.prompts === n && !this.at) { this.lookedAt = 0; this.read(); } }, this.settleMs + 50);
      if (t.unref) t.unref();
    } else if (!this.seen) {
      this.list(this.pid).then((pids) => { if (pids && this.at && this.prompts === n) { this.own = new Set(pids); this.seen = true; } }, () => {});
    }
  }

  // Someone, or the app, typed.
  typed(data) {
    if (this.program && /[\r\n\x03\x04]/.test(data)) { this.counts = 0; this.lookedAt = Date.now(); }
    if (!/[\r\n]/.test(data)) return;
    // (Also before the first prompt: the app starts an agent by typing its
    // command into a shell that is still loading its profile.)
    if (this.at) { this.at = false; this.lookedAt = 0; this.enteredAt = Date.now(); } else this.ahead = true;
  }

  // What is known without asking: 'shell' | 'program' | null
  get known() { return this.at ? 'shell' : this.program ? 'program' : null; }

  async read() {
    if (!this.prompts || this.at) return this.known;
    if (this.program) { this._again(); return 'program'; }
    if (!this.looking && Date.now() - this.lookedAt >= LOOK_GAP_MS) {
      const n = this.prompts, from = Date.now();
      this.looking = this.list(this.pid).catch(() => null).then((pids) => {
        this.lookedAt = Date.now();
        this.blind = !pids;
        if (!pids || this.at || this.prompts !== n) return; // or finished meanwhile
        this.pids = pids.filter((p) => !this.own.has(p));
        this.program = this.pids.length > 0;
        this.counts = 0;
        // Long after a prompt nothing has started, and nothing was typed since.
        if (!this.program && !this.ahead && this.enteredAt < this.promptAt && from - this.promptAt >= this.sureMs) this.at = true;
      }).finally(() => { this.looking = null; });
    }
    if (this.looking) await this.looking;
    // The shell itself is busy: a loop, a cmdlet, a line that goes on.
    return this.known || (this.blind ? null : 'shell');
  }

  _again() {
    if (this.looking || this.counts >= this.againMs.length || Date.now() - this.lookedAt < this.againMs[this.counts]) return;
    const n = this.prompts;
    this.counts++;
    this.looking = this.list(this.pid).catch(() => null).then((pids) => {
      this.lookedAt = Date.now();
      const more = (pids || []).filter((p) => !this.own.has(p));
      if (more.length && this.program && this.prompts === n) this.pids = more;
    }).finally(() => { this.looking = null; });
  }
}

module.exports = { Foreground, consolePids };
