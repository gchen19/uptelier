'use strict';

// What each window is doing, as one of a few states the list, the header and
// the push notifications all share.
//
// A window is a plain shell or it runs an agent. For an agent:
//   asking   blocked on the user: a permission prompt or a choice. `ask` says
//            which, with the question and the option labels.
//   working  a turn is in progress. `detail` is the agent's own status line.
//   done     the turn finished and nobody has looked yet. `commandRunning`: a
//            command it left in the background has not (a CI watch, a dev
//            server), so it says "Turn ended" and not "Done".
//   stopped  the turn ended on an error the agent can't continue from.
//   idle     nothing running and nothing unread.
// A shell is `shell`; `detail` is empty and `running` says whether output is
// still arriving.
//
// Three sources, in this order:
//   1. The screen. Every agent adapter (public/agents.js) can find a numbered
//      choice waiting for an answer and the "working" line on plain text rows,
//      so this works for any agent, hooked or not, on any engine.
//   2. The agent's own note of what it is doing, where it keeps one (Claude:
//      lib/agents/claude.js, sessionStatus). A spinner can be off the screen
//      with the agent still at work: behind an open menu, cut off on a narrow
//      phone, or replaced by "Waiting for 1 dynamic workflow to finish".
//   3. The agent's hooks, where it has them (scripts/hooks/session-notify.js):
//      what a permission prompt is for, the last message of a finished turn,
//      and why a turn failed. Hooks refine a state; they never contradict a
//      prompt or a spinner that is on screen right now.
//
// derive() is pure (previous state + one observation -> next state) so the
// rules are testable without a terminal.

const fs = require('fs');
const path = require('path');

const AG = require('../public/agents.js');
const { sameQuestion } = require('../public/claude-chat.js');

const STATES = ['asking', 'working', 'done', 'stopped', 'idle', 'shell'];

// A question that asks leave to do one thing, as opposed to a pick among
// alternatives. Covers the agents' own wording: Claude ("Do you want to
// proceed?", "Do you want to make this edit to x?"), Gemini ("Allow
// execution of ...?"), Copilot/Codex ("Allow ...?", "approve"), folder trust.
const PERMISSION_RE = /\b(proceed|allow|permission|approve|approval|trust|do you want to (make|run|create|edit|write|delete|use|fetch|overwrite))\b/i;

const DETAIL_MAX = 160;
const OPTION_MAX = 80;
const OPTIONS_MAX = 8;

function clean(s, max) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// An agent's reply as one plain line: its markdown marks say nothing on a
// lock screen or in a list row.
function plain(s, max) {
  return clean(String(s || '').replace(/```[a-z]*|[`*_#>]+/gi, ' '), max);
}

// The working line without its spinner glyph: "✳ Reading… (2s)" -> "Reading… (2s)".
function workLine(s) {
  return clean(String(s || '').replace(/^[^A-Za-z0-9(]+/, ''), DETAIL_MAX);
}

function adapterFor(agent) {
  return AG.byId(agent) || AG.byId('generic') || null;
}

// The agent's screen, read with its adapter. -> { prompt, working }
function readScreen(agent, lines) {
  const a = adapterFor(agent);
  const out = { prompt: null, working: '' };
  if (!a || !Array.isArray(lines) || !lines.length) return out;
  try { out.prompt = (a.findPrompt && a.findPrompt(lines)) || null; } catch (_) { out.prompt = null; }
  try { out.working = (a.findWorking && a.findWorking(lines)) || ''; } catch (_) { out.working = ''; }
  return out;
}

function askFrom(prompt, hook, since) {
  const options = (prompt.options || []).slice(0, OPTIONS_MAX).map((o) => ({
    n: o.n,
    label: clean(o.label, OPTION_MAX),
    selected: !!o.selected,
    ...(o.seq ? { seq: o.seq } : {}), // the keys that pick it, where its number doesn't
  }));
  // A permission hook that fired for this prompt names the tool and its
  // argument; the question on screen is then the generic "proceed?".
  const perm = hook && hook.event === 'permission' && hook.ts >= since - 2000 ? hook : null;
  const whole = clean(prompt.question, Infinity);
  // Of a long one the end is kept: that is where it asks. A command to be
  // allowed is one long sentence, and known by its start.
  const long = whole.length > DETAIL_MAX;
  const last = long ? whole.split(/(?<=[.!?])\s+(?=[A-Z])/).pop() : whole;
  const type = perm || PERMISSION_RE.test(last) ? 'permission' : 'choice';
  const question = !long ? whole : type === 'permission' && last.length > DETAIL_MAX ? clean(last, DETAIL_MAX) : `…${whole.slice(1 - DETAIL_MAX)}`;
  const ask = { type, question, options };
  if (prompt.nav || prompt.enter || prompt.page || prompt.held) ask.nav = true; // (a number does nothing there; terms are to be read first)
  if (prompt.multi) ask.multi = true; // takes more than one key: not answered from the list
  if (perm && perm.tool) ask.tool = clean(perm.tool, 40);
  if (perm && perm.summary) ask.summary = clean(perm.summary, DETAIL_MAX);
  return ask;
}

// prev: the state derive() returned last time for this window, or null.
// obs: {
//   agent    id of the agent running in the window, or null (a shell)
//   lines    the visible screen, top to bottom (agents only); null when it
//            could not be read
//   doing    what the agent itself says: 'busy', 'shell', ... or '' (see
//            agents.sessionStatus)
//   running  output arrived recently (the engine's own signal)
//   viewed   a client is looking at the window right now
//   quiet    (shells) the user asked to be told, and output just stopped
//   hook     the window's latest hook record, or null
//   now      ms
// }
function derive(prev, obs) {
  const now = obs.now || Date.now();
  const keep = (next) => {
    // `since` moves only when the state itself changes, so "working 4m" and
    // "done 12m ago" count from the right moment.
    const same = prev && prev.status === next.status && prev.agent === next.agent
      && (next.status !== 'asking' || (prev.ask && sameQuestion(prev.ask.question, next.ask.question)));
    return { ...next, since: same ? prev.since : now };
  };

  if (!obs.agent) {
    // A shell someone asked to be told about (obs.quiet: its output just
    // stopped) is "done" until they look, like an agent's finished turn.
    const unseen = prev && prev.kind === 'shell' && prev.status === 'done' && !obs.viewed && !obs.running;
    if (obs.quiet || unseen) {
      return keep({ kind: 'shell', agent: null, status: 'done', detail: 'Output stopped', ask: null, running: false });
    }
    return keep({ kind: 'shell', agent: null, status: 'shell', detail: '', ask: null, running: !!obs.running });
  }

  const base = { kind: 'agent', agent: obs.agent, ask: null, detail: '', running: !!obs.running };
  const hook = obs.hook || null;
  const { prompt, working } = readScreen(obs.agent, obs.lines);
  const was = prev && prev.kind === 'agent' && prev.agent === obs.agent ? prev : null;

  if (prompt) {
    return keep({ ...base, status: 'asking', ask: askFrom(prompt, hook, was && was.status === 'asking' ? was.since : now) });
  }
  const turnStart = was && (was.status === 'working' || was.status === 'asking') ? was.since : 0;
  const hookIsNew = hook && was && hook.ts >= (was.status === 'done' || was.status === 'stopped' ? was.since - 5000 : turnStart);
  const failed = !!hookIsNew && hook.event === 'fail' && was.status !== 'idle';
  // (Busy with a workflow, and its own turn failed: that is news now.)
  if (working || (obs.doing === 'busy' && !failed)) {
    return keep({ ...base, status: 'working', detail: workLine(working) });
  }
  // A screen that could not be read says nothing about how the turn went.
  if (!obs.lines && was && (was.status === 'working' || was.status === 'asking')) return keep({ ...was, running: !!obs.running });

  // Nothing on screen says busy. What ended, if anything?
  if (failed) {
    if (obs.viewed && was.status === 'stopped') return keep({ ...base, status: 'idle' });
    return keep({ ...base, status: 'stopped', detail: clean(hook.error || hook.message, DETAIL_MAX) });
  }
  const over = { status: 'done', commandRunning: obs.doing === 'shell' };
  const finished = was && (was.status === 'working' || was.status === 'asking');
  const unread = was && (was.status === 'done' || was.status === 'stopped');
  if (finished || unread) {
    if (obs.viewed) return keep({ ...base, status: 'idle' });
    if (unread) return keep({ ...base, ...(was.status === 'done' ? over : { status: was.status }), detail: was.detail });
    const stopped = hook && hook.event === 'stop' && hookIsNew;
    // An answered prompt with no turn after it (a folder-trust question, a
    // cancelled dialog) finished nothing: that is idle, not news.
    if (was.status === 'asking' && !stopped) return keep({ ...base, status: 'idle', seenHookTs: hook ? hook.ts : 0 });
    return keep({ ...base, ...over, detail: stopped ? plain(hook.message, DETAIL_MAX) : '' });
  }
  // A hook can report the end of a turn the screen never showed as working
  // (a reply faster than the poll): still worth a "done".
  if (was && was.status === 'idle' && hook && hook.event === 'stop' && hook.ts > was.since && hook.ts > (was.seenHookTs || 0) && !obs.viewed) {
    return keep({ ...base, ...over, detail: plain(hook.message, DETAIL_MAX) });
  }
  return keep({ ...base, status: 'idle', seenHookTs: hook ? hook.ts : (was && was.seenHookTs) || 0 });
}

// ---- hook records ----------------------------------------------------------

// One small file per window, next to the window records but in their own
// folder: <sessionsDir>/status/<window key>.json. Written by the hook, read
// here; a record is advice, so anything malformed is simply ignored.
function statusDir(sessionsDir) { return path.join(sessionsDir, 'status'); }

function readHook(sessionsDir, files) {
  for (const f of files || []) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(statusDir(sessionsDir), f), 'utf8')); } catch (_) { continue; }
    if (!j || typeof j !== 'object' || typeof j.event !== 'string' || !Number.isFinite(j.ts)) continue;
    return {
      event: j.event,
      ts: j.ts,
      message: typeof j.message === 'string' ? j.message : '',
      error: typeof j.error === 'string' ? j.error : '',
      tool: typeof j.tool === 'string' ? j.tool : '',
      summary: typeof j.summary === 'string' ? j.summary : '',
    };
  }
  return null;
}

function forgetHook(sessionsDir, files) {
  for (const f of files || []) { try { fs.unlinkSync(path.join(statusDir(sessionsDir), f)); } catch (_) {} }
}

// ---- tracker ---------------------------------------------------------------

// Holds the last state per window ("session:index") and says which windows
// just changed into a state worth a notification.
class StatusTracker {
  constructor() {
    this.states = new Map();
  }

  get(key) { return this.states.get(key) || null; }

  // -> { state, entered } where entered is 'asking' | 'done' | 'stopped' when
  // this observation moved the window into that state, else null.
  update(key, obs) {
    const prev = this.states.get(key) || null;
    const state = derive(prev, obs);
    this.states.set(key, state);
    let entered = null;
    if (state.status === 'asking' || state.status === 'done' || state.status === 'stopped') {
      const changed = !prev || prev.status !== state.status
        || (state.status === 'asking' && (!prev.ask || !sameQuestion(prev.ask.question, state.ask.question)));
      // The first sighting of a window is a baseline, not an event: a server
      // restart must not re-announce every prompt that was already waiting.
      if (changed && prev) entered = state.status;
    }
    return { state, entered };
  }

  // Drop windows that no longer exist.
  prune(liveKeys) {
    for (const k of this.states.keys()) if (!liveKeys.has(k)) this.states.delete(k);
  }

  forget(key) { this.states.delete(key); }
}

// The public shape of a state (what /api/windows carries).
function publicState(state) {
  if (!state) return { kind: 'shell', agent: null, status: 'shell', detail: '', ask: null, since: 0 };
  return {
    kind: state.kind,
    agent: state.agent,
    status: state.status,
    detail: state.detail || '',
    commandRunning: !!state.commandRunning,
    ask: state.ask || null,
    since: state.since || 0,
  };
}

// Does the terminal's bell say something this state doesn't? Not when an agent
// waits for a workflow it started (working, with nothing to show for it): that
// is a Stop hook that rings at the end of every turn.
function bellCounts(state) {
  return state.status === 'shell' || state.status === 'idle' || (state.status === 'working' && !!state.detail);
}

// Notification text for a window that just entered `status`.
// -> { title, body }. title is the terminal's own name; body says what it
// wants, in words that read alone on a lock screen.
function notification(name, state) {
  const title = clean(name, 60) || 'Hearthbay';
  let body;
  if (state.status === 'asking') {
    const ask = state.ask || {};
    if (ask.type === 'permission') {
      const what = ask.summary ? `${ask.tool ? ask.tool + ': ' : ''}${ask.summary}` : ask.question;
      body = `Needs permission${what ? ' · ' + what : ''}`;
    } else {
      const opts = (ask.options || []).map((o) => o.label).filter(Boolean);
      body = `Needs a choice${ask.question ? ' · ' + ask.question : ''}`;
      if (opts.length && opts.length <= 4) body += ` (${opts.join(' / ')})`;
    }
  } else if (state.status === 'done') {
    body = `${state.commandRunning ? 'Turn ended · a command is still running' : 'Done'}${state.detail ? ' · ' + state.detail : ''}`;
  } else if (state.status === 'stopped') {
    body = `Stopped${state.detail ? ' · ' + state.detail : ''}`;
  } else {
    body = 'Wants your attention';
  }
  return { title, body: clean(body, 180) };
}

module.exports = {
  STATES, derive, readScreen, StatusTracker, publicState, bellCounts, notification,
  readHook, forgetHook, statusDir, PERMISSION_RE,
};
