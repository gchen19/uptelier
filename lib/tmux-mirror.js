// tmux mirror: Hearthbay-handled terminals (HEARTHBAY_ENGINE=native, hearthd)
// shown as a tmux session, so they can be reached from any terminal with
// `tmux attach -t hearth-<session>` as well as from the app.
//
// One tmux session per Hearthbay session, one tmux window per terminal. Each
// window runs `hearth attach --passive --no-prefix <target>`: a second view of
// the same terminal, not a copy. Passive means looking at it from tmux does
// not take the terminal's size away from the phone; typing there does (the
// usual "whoever typed last sets the size" rule).
//
// tmux owns nothing here. Killing the mirror session loses no terminal (it is
// rebuilt on the next sync), and a terminal that ends closes its tmux window.
// Only sessions this module marked (@hearth_ns) are ever changed.

const { execFile } = require('child_process');
const path = require('path');

const SEP = '|#|';
const RETRY_MS = 10000; // a window that keeps closing is not re-made faster than this

// tmux session names can't hold '.' or ':'.
const clean = (s) => String(s).replace(/[.:\s]+/g, '_');
function mirrorName(ns, session) {
  return ns && ns !== 'default' ? `hearth-${clean(ns)}-${clean(session)}` : `hearth-${clean(session)}`;
}
// A window name as tmux gives it back, or every sync would rename the window
// again: it doubles "\\", keeps every "#" sent before a "[", and drops a ";" at the end.
const nameFor = (s) => String(s).replace(/\\/g, '/').replace(/#+(?=\[)/g, '').slice(0, 60).replace(/[\ud800-\udbff]$/, '').replace(/[\s;]+$/, '');
// tmux expands formats in the names it is given, "#(command)" too, and these
// can come from whatever runs in a terminal.
const literal = (s) => s.replace(/#/g, '##');
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// The command a mirror window runs.
function attachCommand({ node = process.execPath, cli = path.join(__dirname, '..', 'bin', 'hearth'), ns, stateDir, target }) {
  const env = ['HEARTHD_NO_AUTOSTART=1']; // a view never starts a daemon
  if (stateDir) env.push(`HEARTHD_STATE_DIR=${shq(stateDir)}`);
  return `exec env ${env.join(' ')} ${shq(node)} ${shq(cli)} --ns=${shq(ns)} attach --passive --no-prefix ${shq(target)}`;
}

// What to do, from what exists. Pure: no tmux here.
//   windows: [{ session, index, title }]  Hearthbay's terminals
//   state:   { sessions: [{ name, ns }], windows: [{ session, id, index, target, name }] }
//   recent:  Map(target -> ms) of windows made lately (see RETRY_MS)
// Returns { actions: [...], conflicts: [names] }. Actions, in order:
//   { do: 'new-session' | 'new-window', session, target, index, title }
//   { do: 'rename', id, title } | { do: 'kill-window', id } | { do: 'kill-session', session }
function plan(windows, state, { ns, now = Date.now(), recent = new Map() } = {}) {
  const mark = ns || 'default';
  const actions = [];
  const conflicts = [];
  const wanted = new Map(); // mirror session -> [{ target, index, title }]
  for (const w of windows) {
    const name = mirrorName(ns, w.session);
    if (!wanted.has(name)) wanted.set(name, []);
    wanted.get(name).push({ target: `${w.session}:${w.index}`, index: w.index, title: nameFor(w.title) || w.name || `${w.session}:${w.index}` });
  }
  const sessions = new Map(state.sessions.map((s) => [s.name, s]));
  const mine = (name) => sessions.has(name) && sessions.get(name).ns === mark;
  for (const [name, list] of wanted) {
    if (sessions.has(name) && !mine(name)) { conflicts.push(name); continue; }
    const have = state.windows.filter((x) => x.session === name);
    const byTarget = new Map(have.filter((x) => x.target).map((x) => [x.target, x]));
    const taken = new Set(have.map((x) => x.index));
    let exists = sessions.has(name);
    for (const w of list.sort((a, b) => a.index - b.index)) {
      const cur = byTarget.get(w.target);
      if (cur) {
        if (cur.name !== w.title) actions.push({ do: 'rename', id: cur.id, title: w.title });
        continue;
      }
      if (now - (recent.get(w.target) || 0) < RETRY_MS) continue;
      // The same number as in the app when it is free.
      const index = taken.has(w.index) ? null : w.index;
      actions.push({ do: exists ? 'new-window' : 'new-session', session: name, target: w.target, index, title: w.title });
      exists = true;
      if (index !== null) taken.add(index);
    }
  }
  // Views of terminals that are gone. A window the user added themselves (no
  // target) is left alone, and so is its session.
  for (const s of state.sessions) {
    if (s.ns !== mark) continue;
    const have = state.windows.filter((x) => x.session === s.name);
    const want = new Set((wanted.get(s.name) || []).map((w) => w.target));
    const stale = have.filter((x) => x.target && !want.has(x.target));
    if (stale.length && stale.length === have.length && !want.size) actions.push({ do: 'kill-session', session: s.name });
    else for (const x of stale) actions.push({ do: 'kill-window', id: x.id });
  }
  return { actions, conflicts };
}

class TmuxMirror {
  // opts: ns, stateDir, tmux ('tmux'), exec (for tests), log
  constructor(opts = {}) {
    this.ns = opts.ns || 'default';
    this.stateDir = opts.stateDir;
    this.tmux = opts.tmux || 'tmux';
    this.exec = opts.exec || ((args) => new Promise((resolve, reject) => {
      // -u: started without LANG, tmux would print "_" for what is not ASCII.
      execFile(this.tmux, ['-u', ...args], { timeout: 5000 }, (err, out) => (err ? reject(err) : resolve(String(out))));
    }));
    this.log = opts.log || ((m) => console.warn(`tmux mirror: ${m}`));
    this.recent = new Map();
    this.busy = false;
    this.warned = new Set();
    this.names = [];
  }

  async available() {
    try { await this.exec(['-V']); return true; } catch (_) { return false; }
  }

  async state() {
    const rows = async (args) => {
      try { return (await this.exec(args)).split('\n').filter(Boolean).map((l) => l.split(SEP)); }
      catch (_) { return []; } // no tmux server yet: nothing exists
    };
    const sessions = (await rows(['list-sessions', '-F', ['#{session_name}', '#{@hearth_ns}'].join(SEP)]))
      .map(([name, ns]) => ({ name, ns: ns || '' }));
    const windows = (await rows(['list-windows', '-a', '-F', ['#{session_name}', '#{window_id}', '#{window_index}', '#{@hearth_target}', '#{window_name}'].join(SEP)]))
      .map(([session, id, index, target, ...name]) => ({ session, id, index: Number(index), target: target || '', name: name.join(SEP) }));
    return { sessions, windows };
  }

  // Bring tmux in line with Hearthbay's terminals. Never throws.
  async sync(windows) {
    if (this.busy) return;
    this.busy = true;
    try {
      const { actions, conflicts } = plan(windows, await this.state(), { ns: this.ns, recent: this.recent });
      for (const name of conflicts) {
        if (this.warned.has(name)) continue;
        this.warned.add(name);
        this.log(`a tmux session named ${name} already exists and is not a mirror; leaving it alone`);
      }
      this.names = [...new Set(windows.map((w) => mirrorName(this.ns, w.session)))].filter((n) => !conflicts.includes(n));
      for (const a of actions) {
        try { await this.apply(a); } catch (e) { this.log(`${a.do} failed: ${String(e.message).split('\n')[0]}`); }
      }
    } catch (e) {
      this.log(String(e.message).split('\n')[0]);
    } finally {
      this.busy = false;
    }
  }

  async apply(a) {
    if (a.do === 'kill-window') return this.exec(['kill-window', '-t', a.id]);
    if (a.do === 'kill-session') return this.exec(['kill-session', '-t', `=${a.session}`]);
    if (a.do === 'rename') return this.exec(['rename-window', '-t', a.id, '--', literal(a.title)]);
    const cmd = attachCommand({ ns: this.ns, stateDir: this.stateDir, target: a.target });
    this.recent.set(a.target, Date.now());
    let id;
    if (a.do === 'new-session') {
      id = (await this.exec(['new-session', '-d', '-P', '-F', '#{window_id}', '-s', a.session, '-n', literal(a.title), '-x', '200', '-y', '50', cmd])).trim();
      // (set-option takes no '=' exact-match prefix; an exact name wins anyway.)
      await this.exec(['set-option', '-t', a.session, '@hearth_ns', this.ns]);
      if (a.index !== null) { try { await this.exec(['move-window', '-s', id, '-t', `=${a.session}:${a.index}`]); } catch (_) { /* same number already */ } }
    } else {
      const at = a.index !== null ? `=${a.session}:${a.index}` : `=${a.session}:`;
      id = (await this.exec(['new-window', '-d', '-P', '-F', '#{window_id}', '-t', at, '-n', literal(a.title), cmd])).trim();
    }
    // The name is the app's title, and the window goes when its view ends.
    for (const [k, v] of [['@hearth_target', a.target], ['automatic-rename', 'off'], ['allow-rename', 'off'], ['remain-on-exit', 'off']]) {
      try { await this.exec(['set-option', '-w', '-t', id, k, v]); } catch (_) { /* the view already ended */ }
    }
    return id;
  }
}

module.exports = { TmuxMirror, plan, mirrorName, attachCommand, RETRY_MS };
