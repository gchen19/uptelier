'use strict';

// Which of the things that happen in the terminals become a notification, on
// which device, and when. The server's status pass (server.js, statusTick)
// says what it saw; lib/push-manager.js delivers.
//
// Three tiers:
//   high    the user is needed: a permission, a choice, a failed turn, a reply
//           that ends in a question, an agent's bell, a shell they asked to be
//           told about. Sent at once and kept for a phone that is out of reach.
//           An unanswered permission or choice is repeated once.
//   normal  an agent has finished. Held for a while: opened or gone on since,
//           it is dropped; several together are one notification.
//   low     a turn that ended with a command still running, a shell's bell.
//
// Each device picks a level (LEVELS) and mutes terminals; a muted terminal is
// still heard when it needs the user, unless the device says otherwise. What
// is held is therefore put together for each device on its own.
//
// The number on the app's icon is how many terminals need the user now, by the
// same choices of the device. Every message brings it along. When a terminal no
// longer needs anybody and a device still shows a higher number (it was answered
// on another computer, with the app closed here), that device gets a quiet
// message of its own: it lowers the number and takes the answered requests away
// (public/sw.js). Apple allows no message that shows nothing.
//
// No timers in here: tick(now) is called on every status pass.

const crypto = require('crypto');

const LEVELS = {
  needs: ['high'],
  finished: ['high', 'normal'],
  all: ['high', 'normal', 'low'],
};
const DEFAULT_LEVEL = 'finished';

const HOLD_MS = 2 * 60 * 1000;
const REMIND_MS = 10 * 60 * 1000;
// A bell often comes with the very thing the next pass sees (a Stop hook that
// rings, a prompt being drawn). Long enough for that pass.
const BELL_GRACE_MS = 6 * 1000;
const BELL_AFTER_MS = 15 * 1000;

// A number is lowered when it has stayed too high for this long. An open app
// does it by itself, and says so, well within that.
const SETTLE_MS = 10 * 1000;

const HIGH_TTL_S = 60 * 60;
const SETTLED_TTL_S = 24 * 60 * 60;
const HELD_TTL_S = 60;

const NAMES_MAX = 4;
// Of the terminals that need nobody any more, the last ones are named in every
// message (a push holds 4 kB).
const OVER_MAX = 20;

function tierOf(state) {
  if (state.status === 'asking' || state.status === 'stopped') return 'high';
  if (state.status !== 'done') return null;
  if (state.kind === 'shell' || state.question) return 'high';
  return state.commandRunning ? 'low' : 'normal';
}

// Does it need the user right now? ringing: its bell rings, and says something
// the state doesn't. (As needsNow() in public/index.html.)
const needsNow = (state, ringing) => tierOf(state) === 'high' || (!!ringing && state.kind !== 'shell');

// prefs: what the device chose (PushManager.prefs).
function wants(prefs, tier, w) {
  const p = prefs || {};
  const muted = (p.mutedSessions || []).includes(w.session) || (p.mutedWindows || []).includes(`${w.session}:${w.index}`);
  if (muted && (tier !== 'high' || p.muteAll)) return false;
  return (LEVELS[p.level] || LEVELS[DEFAULT_LEVEL]).includes(tier);
}

// A push service replaces what it still holds under the same topic: 32
// characters at most, of the URL-safe alphabet.
const topic = (tag) => crypto.createHash('sha256').update(tag).digest('base64url').slice(0, 32);

const winTag = (w) => `win-${w.session}-${w.index}`;
const askTag = (w) => `ask-${w.session}-${w.index}`;

// One terminal's news. A request has a tag of its own, so that it is a new
// notification, with its sound, and not a quiet change of an unread "Done";
// `replaces` takes that one away.
function single(e, extra = {}) {
  const high = e.tier === 'high';
  const again = !!extra.again;
  const tag = high ? askTag(e.w) + (again ? '-again' : '') : winTag(e.w);
  return {
    payload: {
      title: e.title,
      body: again ? `Still waiting · ${e.body}` : e.body,
      tag,
      renotify: high,
      replaces: [winTag(e.w), askTag(e.w), `${askTag(e.w)}-again`].filter((t) => t !== tag),
      data: { session: e.w.session, index: e.w.index, kind: e.kind, tier: e.tier },
    },
    options: { TTL: high ? HIGH_TTL_S : HELD_TTL_S, urgency: high ? 'high' : 'normal', topic: topic(`win-${e.key}`) },
  };
}

// Several at once, for one device.
function group(list, id) {
  const names = list.map((e) => e.title);
  const shown = names.length > NAMES_MAX ? names.slice(0, NAMES_MAX - 1) : names;
  const more = names.length - shown.length;
  const finished = list.every((e) => e.tier === 'normal');
  return {
    payload: {
      title: finished ? `${list.length} terminals finished` : `News from ${list.length} terminals`,
      body: shown.join(', ') + (more ? ` and ${more} more` : ''),
      tag: `finished-${id}`,
      renotify: true,
      replaces: list.flatMap((e) => [winTag(e.w), askTag(e.w), `${askTag(e.w)}-again`]),
      data: { list: true, kind: 'finished', tier: 'normal' },
    },
    options: { TTL: HELD_TTL_S, urgency: 'normal', topic: topic('finished') },
  };
}

// n: how many still need the user.
const settled = (n) => ({
  payload: {
    title: n ? `${n} ${n === 1 ? 'terminal needs' : 'terminals need'} you` : 'Nothing needs you now',
    body: 'Another one was answered or closed.',
    tag: 'settled',
    silent: true,
    data: { list: true, kind: 'settled', tier: 'quiet' },
  },
  options: { TTL: SETTLED_TTL_S, urgency: 'normal', topic: topic('settled') },
});

class Notifier {
  // push: the PushManager. Its send(fn) asks fn(prefs) for every device ->
  // { payload, options }, or null to leave that one out. Its devices() are those
  // prefs, with `badge`: the number that device shows, if it is known.
  constructor({ push, icon = () => undefined, log = () => {}, holdMs = HOLD_MS, remindMs = REMIND_MS, bellMs = BELL_GRACE_MS, settleMs = SETTLE_MS } = {}) {
    Object.assign(this, { push, icon, log, holdMs, remindMs, bellMs, settleMs });
    this.held = new Map();   // key -> { key, w, tier, kind, title, body, due, sentTo }
    this.bells = new Map();  // key -> the same, for a bell in its grace
    this.turns = new Map();  // key -> { since, sig, entry } the last finished turn told
    this.asks = new Map();   // key -> { entry, at, told, viewed } to repeat if unanswered
    this.lastNews = new Map(); // key -> ms something was told (or held) about it
    this.groups = 0;
    this.needs = new Map();  // key -> { session, index } of those that need the user now
    this.over = new Map();   // key -> ms it stopped needing them, the latest last
    this.now = 0;            // of the last pass
  }

  // One window, as this pass found it.
  // text: () -> { title, body } of its news (window-status, notification).
  // ringing: its bell rings, and says something the state doesn't.
  // bell: it began to.
  observe(w, { state, entered, viewed, ringing = false, bell = null, text, now }) {
    const key = `${w.session}:${w.index}`;
    const where = { session: w.session, index: w.index };
    const make = (tier, kind, t, due) => ({ key, w: where, tier, kind, title: t.title, body: t.body, due, sentTo: new Set() });

    this.now = now;
    if (!needsNow(state, ringing)) this._over(key, now);
    else { this.needs.set(key, where); this.over.delete(key); }

    // A request that is over, or on a screen someone looks at.
    const ask = this.asks.get(key);
    if (ask && state.status !== 'asking') this.asks.delete(key);
    else if (ask) { ask.viewed = viewed; if (viewed) ask.at = now + this.remindMs; }

    if (this.held.has(key) && (viewed || state.status !== 'done')) {
      // (A shell's bell is held too: nothing it does next takes it back.)
      const e = this.held.get(key);
      if (viewed || e.kind !== 'bell') {
        this.held.delete(key);
        this.lastNews.delete(key); // nothing was told: its bell still counts
        this.log(`Notify: ${key} ${e.kind} dropped (${viewed ? 'opened' : 'went on'})`);
      }
    }
    if (viewed || entered) this.bells.delete(key);

    if (entered === 'asking') {
      const e = make('high', state.ask && state.ask.type === 'permission' ? 'permission' : 'choice', text(), 0);
      // On show already: said only if it is left standing.
      this.asks.set(key, { entry: e, at: now + this.remindMs, told: !viewed, viewed });
      if (!viewed) this._now(e, now);
    } else if (entered === 'stopped' && !viewed) {
      this._now(make('high', 'stopped', text(), 0), now);
    }

    if (state.status !== 'done') this.turns.delete(key);
    else if (!viewed) this._turn(key, state, entered, make, text, now);

    if (bell && !viewed && !entered && now - (this.lastNews.get(key) || 0) > BELL_AFTER_MS) {
      const e = make(state.kind === 'shell' ? 'low' : 'high', 'bell', bell, now + this.bellMs);
      if (e.tier === 'high') this.bells.set(key, e);
      else if (!this.held.has(key)) this.held.set(key, { ...e, due: now + this.holdMs });
    }
  }

  // A finished turn: when it ends, and again when what is known of it changes
  // while it is unread. The command it left has ended and Claude did not go on
  // (now it is "Done"), or its last words came late, and were a question.
  _turn(key, state, entered, make, text, now) {
    const was = this.turns.get(key);
    // First seen finished: a baseline, like everything at the server's start.
    if (!was && entered !== 'done') return;
    const sig = `${!!state.commandRunning}|${state.question || ''}`;
    const same = was && was.since === state.since && entered !== 'done';
    if (same && was.sig === sig) {
      // Its words can come a pass later than its end.
      if (this.held.get(key) === was.entry) Object.assign(was.entry, text());
      return;
    }
    // A question that has been told: whatever the command does, that is what matters.
    if (same && state.question && state.question === was.question) { was.sig = sig; return; }
    const tier = tierOf(state);
    const kind = state.question ? 'question' : state.commandRunning ? 'turn-ended' : 'done';
    const e = make(tier, kind, text(), now + this.holdMs);
    this.turns.set(key, { since: state.since, sig, question: state.question || '', entry: e });
    if (tier === 'high') { this._now(e, now); return; }
    if (same) e.sentTo = was.entry.sentTo; // who has heard that the turn ended
    this.held.set(key, e);
    this.lastNews.set(key, now);
  }

  _over(key, now) {
    if (!this.needs.delete(key)) return;
    this.over.delete(key);
    this.over.set(key, now);
    if (this.over.size > OVER_MAX) this.over.delete(this.over.keys().next().value);
  }

  _count(d) {
    let n = 0;
    for (const w of this.needs.values()) if (wants(d, 'high', w)) n++;
    return n;
  }

  // Does this device show more than there is? Only what was seen to end counts:
  // a server that has just started doesn't know of the questions it was told
  // before, and nobody has answered them for that.
  _tooHigh(d, now, all) {
    if (!this.over.size || !(this._count(d) < d.badge)) return false;
    return all || now - [...this.over.values()].pop() >= this.settleMs;
  }

  _now(e, now) {
    this.held.delete(e.key);
    this.bells.delete(e.key);
    this.lastNews.set(e.key, now);
    return this._send(`${e.key} ${e.kind}`, now, (d) => (wants(d, e.tier, e.w) ? single(e) : null));
  }

  _send(what, now, fn) {
    if (!this.push.subscriptionCount()) return Promise.resolve();
    const icon = this.icon();
    let n = 0;
    // (Before the first await in send() every device has been asked.)
    const done = this.push.send((d) => {
      const m = fn(d);
      if (!m) return null;
      n++;
      // at: which of two is the older, should they arrive together.
      const needs = { count: this._count(d), over: [...this.over.keys()] };
      return { payload: { ...m.payload, icon, needs, data: { ...m.payload.data, at: now } }, options: m.options };
    });
    this.log(`Notify: ${what}; to ${n} device(s)`);
    return Promise.resolve(done).catch((err) => this.log(`Notify: ${what} failed: ${err.message}`));
  }

  // What is due. all: whatever is held, too (the server is stopping).
  tick(now, { all = false } = {}) {
    const sent = [];
    this.now = now;
    for (const [key, e] of this.bells) {
      if (!all && now < e.due) continue;
      this.bells.delete(key);
      sent.push(this._now(e, now));
    }
    for (const a of this.asks.values()) {
      // (Stopping: one that came while it was open, and that nobody was told of.)
      if (a.again || (now < a.at && !(all && !a.told && !a.viewed))) continue;
      a.again = true;
      sent.push(this._send(`${a.entry.key} ${a.entry.kind}, again`, now, (d) => (wants(d, 'high', a.entry.w) ? single(a.entry, { again: true }) : null)));
    }
    const held = [...this.held.values()];
    const due = (e) => all || now >= e.due;
    if (held.some(due)) {
      const id = `${now.toString(36)}-${++this.groups}`;
      const what = held.filter(due).map((e) => `${e.key} ${e.kind}`).join(', ');
      sent.push(this._send(what, now, (d) => {
        // One that is due takes the others along: they are not worth a second.
        const mine = held.filter((e) => wants(d, e.tier, e.w) && !e.sentTo.has(d.id));
        if (!mine.some(due)) return null;
        for (const e of mine) e.sentTo.add(d.id);
        return mine.length === 1 ? single(mine[0]) : group(mine, id);
      }));
      for (const e of held) if (due(e)) this.held.delete(e.key);
    }
    // Last: each of the others has brought the number along.
    if (this.push.devices().some((d) => this._tooHigh(d, now, all))) {
      sent.push(this._send('settled', now, (d) => (this._tooHigh(d, now, all) ? settled(this._count(d)) : null)));
    }
    return Promise.all(sent);
  }

  forget(key) {
    this._over(key, this.now);
    for (const m of [this.held, this.bells, this.turns, this.asks, this.lastNews]) m.delete(key);
  }

  prune(live) {
    for (const k of [...this.needs.keys()]) if (!live.has(k)) this._over(k, this.now);
    for (const m of [this.held, this.bells, this.turns, this.asks, this.lastNews]) {
      for (const k of m.keys()) if (!live.has(k)) m.delete(k);
    }
  }
}

module.exports = { Notifier, LEVELS, DEFAULT_LEVEL, tierOf, wants, needsNow };
