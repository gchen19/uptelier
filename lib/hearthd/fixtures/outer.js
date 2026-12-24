// An "outer terminal" running `hearth attach <target>`: a node-pty ConPTY (the
// layer Windows Terminal / conhost sit on) whose output feeds an
// @xterm/headless Terminal, so a test sees what a user's terminal would.
// Shared by the #106 regression test and the soak harness (#137).
//
// The whole point of this module is close(): the #132 spike's soak harness
// never disposed its outer pty or headless Terminal and leaked ~8-9 MB per
// attach cycle until the host ran out of memory. close() always
//   - ends the `hearth attach` process (Ctrl-B d, else kill()),
//   - disposes every node-pty / xterm listener it registered,
//   - releases the handles node-pty 1.1.0 keeps for an exited Windows PTY
//     (input pipe, conout Worker, dll-path pseudoconsole; see releasePty),
//   - disposes the headless Terminal,
// and drops its own references so nothing outlives the cycle.

const path = require('path');
const { releasePty } = require('../daemon');

const REPO = path.resolve(__dirname, '..', '..', '..');
const HEARTH = path.join(REPO, 'bin', 'hearth');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// opts: { cols, rows, dll (bundled conpty.dll; false = inbox ConPTY), env, cwd,
//         keepRaw (keep all output in o.raw; default keeps a 64 KB tail) }
function openOuter(target, opts = {}) {
  const pty = require('node-pty');
  const { Terminal } = require('@xterm/headless');
  const { cols = 120, rows = 30, dll = true, env = process.env, cwd = REPO, keepRaw = false } = opts;
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
  const p = pty.spawn(process.execPath, [HEARTH, 'attach', target], {
    name: 'xterm-256color', cols, rows, cwd, env, useConptyDll: dll,
  });
  const o = { p, term, raw: '', bytes: 0, exited: false, closed: false, pid: p.pid };
  const disposables = [];
  let onExited;
  const exited = new Promise((r) => { onExited = r; });
  disposables.push(p.onExit(() => { o.exited = true; onExited(); }));
  disposables.push(p.onData((d) => {
    o.bytes += d.length;
    o.raw += d;
    if (!keepRaw && o.raw.length > 128 * 1024) o.raw = o.raw.slice(-64 * 1024);
    term.write(d);
  }));
  // Answer DA1/DSR like a real terminal would.
  disposables.push(term.onData((r) => { if (!o.exited) { try { p.write(r); } catch (_) { /* gone */ } } }));

  o.write = (s) => { if (!o.exited) p.write(s); };
  o.screenText = () => new Promise((res) => term.write('', () => {
    const b = term.buffer.active;
    const out = [];
    for (let i = b.baseY; i < b.baseY + term.rows; i++) out.push(b.getLine(i).translateToString(true));
    res(out);
  }));
  o.resize = (c, r) => { p.resize(c, r); term.resize(c, r); };
  o.waitExit = (ms) => Promise.race([exited.then(() => true), sleep(ms).then(() => o.exited)]);
  o.detach = async (ms = 3000) => {
    if (!o.exited) { try { p.write('\x02d'); } catch (_) { /* gone */ } await o.waitExit(ms); }
    return o.exited;
  };
  // how: 'detach' (default: Ctrl-B d, then a forced end as a fallback) or
  // 'kill' (node-pty kill(); on the inbox-ConPTY path that forks the #106
  // console-list helper, which is exactly what the regression test wants).
  //
  // The fallback deliberately avoids kill() on the inbox path: there, when the
  // helper fails (it always does on this host), node-pty calls
  // process.kill(<shell pid>) 5 s later, by which time that pid may belong to
  // an unrelated process. Terminating the still-running `hearth attach`
  // directly ends the pty the same way, with no deferred kill.
  const forceEnd = () => {
    try {
      if (dll) p.kill(); else process.kill(p.pid);
    } catch (_) { /* gone */ }
  };
  o.close = async ({ how = 'detach' } = {}) => {
    if (o.closed) return;
    o.closed = true;
    if (how === 'kill' && !o.exited) { try { p.kill(); } catch (_) { /* gone */ } }
    if (!o.exited && !(await o.detach())) forceEnd();
    // The inbox kill path waits up to 5 s on its helper before giving up.
    if (!o.exited) await o.waitExit(6000);
    for (const d of disposables.splice(0)) { try { d.dispose(); } catch (_) { /* gone */ } }
    releasePty(p);
    term.dispose();
    o.raw = '';
    o.p = null;
    o.term = null;
  };
  return o;
}

module.exports = { openOuter, HEARTH, REPO, sleep };
