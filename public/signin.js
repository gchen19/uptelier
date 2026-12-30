// The sign-in card (#197, #198): a program in the open terminal waits for a
// sign-in in a browser, and this says which page that is and what comes after.
// What is on the screen is read by signin-detect.js, or the program gave the page
// to $BROWSER (lib/signin-records.js, off by default); here is when the card is up,
// what it says, and its three ways to finish:
//   device    the code to type there, and the page
//   code      the page, and a field for the code it shows (/api/paste)
//   loopback  the page, a field for the address the phone ended on (passed on by
//             lib/signin-relay.js), and the command that needs none of this
//
// The rules it keeps, whatever a program prints:
//   - nothing opens by itself, and nothing here is called safe: the text comes
//     from a terminal, and a device code is a known way to be tricked
//   - it goes in as text, and a command only from the table in signin-detect.js
//   - it takes no focus and lies on no input line
//   - it belongs to one window: what is typed for that one goes to no other
//   - what is pasted is a secret: in its field until sent, and nowhere after
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthSigninCard = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';
  const detect = () => (typeof module === 'object' && module.exports ? require('./signin-detect.js') : root.HearthSignin);

  const GONE_MS = 1200;      // out of sight this long before the card goes: apps redraw
  const CONFIRM_MS = 60000;  // a paste waits this long for a yes
  const MAX_CODE = 4096;
  const MAX_DISMISSED = 100;
  const STALE_MS = 1500;     // the word of what runs in front comes this much later than its text
  const TOLD_MS = 400;       // ... and this much at most where it is asked for a few times a second
  const MAX_ENDED = 12000;   // of one window: more than the rows that are read can hold, 600 columns wide
  const MAX_WINDOWS = 20;
  const ROOM = 200;          // px the whole card needs; with less there is one line of it
  const FAR_MS = 600;        // after the page came, or got another width, the window has its size
  const MAX_FAR = 200 * 1024;

  // The same one, as far as can be told: while its address is being drawn, the
  // end of it is missing.
  function keyOf(f) {
    const s = f.signin;
    return [s.kind, s.host, s.callback ? s.callback.port : '', s.state || (s.kind === 'device' ? '' : s.url), f.deviceCode || ''].join('\n');
  }

  // The same, for one that is known to be over: a device code by the code alone
  // (gh prints no address).
  const endOf = (f) => (f.deviceCode ? `code ${f.deviceCode}` : keyOf(f));
  // (At least all that signin-detect.js takes for one, with whatever around it.)
  const CODES = /(?<![A-Z0-9])([A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8}){1,2}|[A-Z0-9]{8,9})(?![A-Z0-9])/g;
  // Two ids of the server for the job in front: the same one? (lib/pane-state.js:
  // "123.?" is one that it doesn't know the start of.)
  const sameJob = (a, b) => a === b || (!!a && !!b && (a.endsWith('.?') || b.endsWith('.?')) && a.split('.')[0] === b.split('.')[0]);
  // Everything on these lines that could be taken for a sign-in, now or later.
  function allOn(lines, cols) {
    const out = [];
    for (const { signin } of detect().findSignins(lines, cols)) {
      const f = signin.kind === 'device' ? fromUrl(signin.url) : { signin };
      if (f) out.push(endOf(f));
    }
    for (const l of lines) for (const [, c] of String(l).slice(0, 2000).matchAll(CODES)) out.push(`code ${c}`);
    return out;
  }

  // May a code from this page be sent into this agent? Only its own sign-in's:
  // anything else would be a message to it. Also asked by the server
  // (lib/signin-code.js), whose word counts.
  function takesCode(agent, host) {
    return detect().TOOLS.some((t) => t.id === agent && t.kind === 'code' && t.host.test(String(host)));
  }

  // As findSignin() has it, for an address that is known without the screen; null
  // where it is none, or not enough to go on.
  function fromUrl(url) {
    const signin = detect().parseSignin(url);
    if (!signin) return null;
    const t = detect().TOOLS.find((x) => x.id === signin.tool);
    const code = signin.kind === 'device' ? detect().userCode(new URL(signin.url)) : null;
    if (signin.kind === 'device' && !code) return null;
    return { signin, deviceCode: code, wantsCode: false, wantsEnter: false, tool: signin.tool, hint: signin.kind === 'loopback' && t ? t.remote : null };
  }

  // Which sign-in the card shows, if any. No DOM: tested in lib/signin-card.test.js.
  class Watch {
    constructor() { this.dismissed = new Set(); this.ended = new Map(); this.jobs = new Map(); this.job = null; this.clear(); }
    clear() { this.shown = null; this.tapped = null; this.far = null; this.opened = null; this.goneAt = 0; }

    // front: the id of the job in front (lib/pane-state.js), null where nobody
    // knows it. What was seen here, or shown, while another one was in front is
    // that one's (`over`: whose) and nobody else's: also where the shell was not
    // seen between the two, as with the page in the background, or not known to
    // be one. A job's first text comes before the news of it: what is new only a
    // moment ago goes along to it. (Also for a shell function that waits with one
    // `sleep` after another: each is a job. What the screen says since can't tell
    // the two apart: the next program's first text is here before the news of it.)
    // -> true if it is another one than before
    news({ uid, front, now }) {
      let j = this.job = (uid && this.jobs.get(uid)) || null;
      if (!uid || !front) return false;
      if (!j) {
        if (this.jobs.size >= MAX_WINDOWS) this.jobs.delete(this.jobs.keys().next().value);
        this.jobs.set(uid, j = this.job = { front, had: new Map(), over: new Map() });
      }
      if (sameJob(j.front, front)) return false;
      for (const [k, e] of j.had) {
        if (now - e.at < STALE_MS) { e.shell = false; continue; }
        j.had.delete(k);
        // (Seen at the shell it was nobody's who comes back: with `exec` the next
        // program has the shell's own id.)
        j.over.set(k, e.shell ? '' : j.front);
        if (j.over.size > MAX_ENDED) j.over.delete(j.over.keys().next().value);
      }
      j.front = front;
      return true;
    }
    // all: what is on the screen, or shown, with the job of the last news in
    // front. shell: that is the shell. Not to be called while no news comes.
    saw(all, now, shell = false) {
      const j = this.job;
      for (const k of j ? all : []) {
        if (j.over.has(k)) continue;
        const e = j.had.get(k) || { at: now, shell };
        if (shell) e.shell = true;
        j.had.delete(k); // the last ones are kept
        j.had.set(k, e);
        if (j.had.size > MAX_ENDED) j.had.delete(j.had.keys().next().value);
      }
    }

    // The shell is in front: what is on the screen now was printed by a program
    // that has ended, or by `cat`. It stays there when the next one starts, and
    // must not be taken for that one's: a file can show a code of somebody
    // else's right before a real `gh auth login`. all: allOn() of the screen,
    // and of what $BROWSER was given.
    // Only what was seen here can be known: not what was on the screen when the
    // page was loaded after the program had started.
    // sure: is it still the shell? In the background the page gets the text, but
    // no word of who is in front: what is new then may be the program's own.
    atShell({ uid, all, now, sure = true }) {
      this.clear();
      if (!uid || !sure) return;
      let seen = this.ended.get(uid);
      if (!seen) {
        if (this.ended.size >= MAX_WINDOWS) this.ended.delete(this.ended.keys().next().value);
        this.ended.set(uid, seen = new Map());
      }
      this.shell = { uid, now };
      for (const k of all) {
        const at = seen.has(k) ? seen.get(k) : now;
        seen.delete(k); // the last ones are kept
        seen.set(k, at);
        if (seen.size > MAX_ENDED) seen.delete(seen.keys().next().value);
      }
    }
    // Something else is in front. The news of that comes after its first text:
    // what was new a moment ago is its own.
    leftShell(uid, now) {
      const seen = this.shell && this.shell.uid === uid && this.ended.get(uid);
      if (seen) for (const [k, at] of seen) { if (now - at < STALE_MS) seen.delete(k); else seen.set(k, 0); }
      this.shell = null;
    }
    // From now on no such news comes. The word of a program that has just begun
    // would have been the next: what is only a moment old may be its own.
    newsStops(now) {
      const seen = this.shell && this.ended.get(this.shell.uid);
      if (seen) for (const [k, at] of seen) if (now - at < STALE_MS) seen.delete(k);
      if (this.job) for (const [k, e] of this.job.had) if (now - e.at < TOLD_MS) this.job.had.delete(k);
    }
    isEnded(f, uid) {
      if (!f) return false;
      const k = endOf(f), j = this.jobs.get(uid), seen = this.ended.get(uid);
      // (Back in front, after ^Z, it is the one it was.)
      return j && j.over.has(k) ? !sameJob(j.over.get(k), j.front) : !!seen && seen.has(k);
    }

    // As onScreen(), and opened: fromUrl() of what the program gave to $BROWSER,
    // while that waits. It need not be the address it printed (Claude: another
    // host, and one that comes back to the computer), so one of the two is shown
    // and nothing of the other. The printed one goes first: it is the one meant
    // for a browser elsewhere.
    step({ found, opened = null, ...at }) {
      this.leftShell(at.uid, at.now);
      if (this.isEnded(found, at.uid)) found = null;
      if (this.isEnded(opened, at.uid)) opened = null;
      for (const k of ['shown', 'tapped', 'far']) if (this[k] && this.isEnded(this[k], this[k].uid)) this[k] = null;
      const key = opened && keyOf(opened), { uid } = at;
      this.opened = uid && opened ? `${uid}\n${key}` : null;
      // The same one: then as the program gave it, not as it was put together.
      if (found && opened && keyOf(found) === key) found = { ...found, signin: opened.signin };
      // Known from there only, and now it says no more: then it has ended, also
      // for a field somebody is in.
      if (!found && !opened && this.shown && this.shown.given) at = { ...at, busy: false, rows: Infinity };
      if (found || !opened || !uid) return this.onScreen({ found, ...at });
      if (this.shown && this.shown.uid !== uid) this.shown = null;
      const mine = !!this.shown && this.shown.key === key;
      // One off the screen may be back in a moment.
      if (this.tapped || (this.shown && !mine)) { const s = this.onScreen({ found, ...at }); if (s) return s; }
      this.goneAt = 0;
      if (this.dismissed.has(this.opened)) return (this.shown = null);
      if (!at.over({ url: opened.signin.url })) return (this.shown = { ...opened, key, uid, rows: at.rows, given: true });
      if (mine) this.dismiss(); // the line that says so scrolls away, and it would be back
      return null;
    }

    // found: findSignin() of the screen, or null. uid: the window's.
    // over({ url }): does the screen say that this one has ended? rows: of the screen.
    // still(marks): is one of these lines still near its end? (see fromFar)
    // busy: its field is in use. -> what to show: found, with { key, uid }; or null
    onScreen({ found, uid, over, still = () => true, rows, busy, now }) {
      if (!uid) { this.clear(); return null; }
      for (const k of ['shown', 'tapped', 'far']) if (this[k] && this[k].uid !== uid) this[k] = null;
      const put = this.dismissed.has(`${uid}\n${found && keyOf(found)}`);
      let next = found && !put ? { ...found, key: keyOf(found), uid } : null;
      if (!next && this.tapped) {
        if (over({ url: this.tapped.signin.url })) this.tapped = null; else next = this.tapped;
      }
      if (!next && this.far) {
        if (over({ url: this.far.signin.url })) this.far = null; else if (still(this.far.marks)) next = this.far;
      }
      if (next) {
        this.goneAt = 0;
        return (this.shown = { ...next, rows });
      }
      if (!this.shown) return null;
      // Not in sight: it has ended, or an open keyboard has taken its rows, or
      // the program is drawing.
      if (put || over({ url: this.shown.signin.url })) return (this.shown = null);
      if (busy || rows < this.shown.rows) { this.goneAt = 0; return this.shown; }
      if (!this.goneAt) this.goneAt = now;
      if (now - this.goneAt < GONE_MS) return this.shown;
      this.goneAt = 0; // (else it would be looked for, again and again)
      return (this.shown = null);
    }

    dismiss() {
      const s = this.shown;
      for (const k of s ? [`${s.uid}\n${s.key}`, this.opened] : []) { // (both of its addresses)
        if (!k) continue;
        if (this.dismissed.size >= MAX_DISMISSED) this.dismissed.delete(this.dismissed.values().next().value);
        this.dismissed.add(k);
      }
      this.clear();
    }

    // found: findSignin() of the server's text, of which this screen has only the
    // end. marks: that end, by which it is seen that the program goes on.
    fromFar({ found, uid, marks }) {
      const key = keyOf(found);
      if (!uid || !marks.length || this.isEnded(found, uid) || this.dismissed.has(`${uid}\n${key}`)) return false;
      this.far = { ...found, key, uid, marks };
      return true;
    }

    // A link that was tapped in this window. One that comes back to the computer
    // needs the card, also where it stands in a sentence and got none.
    tap(url, uid) {
      const f = uid ? fromUrl(url) : null;
      if (!f || f.signin.kind !== 'loopback') return false;
      this.tapped = { ...f, key: keyOf(f), uid };
      this.dismissed.delete(`${uid}\n${this.tapped.key}`);
      // (Opened by hand: then it is meant, also one that went on after ^Z.)
      if (this.ended.has(uid)) this.ended.get(uid).delete(endOf(f));
      if (this.jobs.has(uid)) this.jobs.get(uid).over.delete(endOf(f));
      return true;
    }
  }

  // The last lines of a text, to know them again on a screen that breaks them
  // elsewhere; and are some of them near the end of this one?
  const bare = (t) => String(t).slice(-2000).replace(/\s+/g, '');
  const marksOf = (lines) => lines.map(bare).filter((t) => t.length > 3).slice(-6).map((t) => t.slice(-40));
  function stands(lines, marks) {
    const end = lines.map(bare).filter((t) => t).slice(-40).join('');
    return marks.some((m) => end.includes(m));
  }

  // What the card says about one. at: { phone, android, local } -- local: the
  // page itself was opened from this computer.
  // -> { host, url, code, warn, open, note, field: null | { label, placeholder, send }, command }
  function words(s, at = {}) {
    const { signin } = s;
    const me = at.phone ? 'your phone' : 'this device';
    const out = { host: signin.shownHost, url: signin.url, code: null, warn: '', open: 'Open page', note: '', field: null, command: null };
    if (signin.kind === 'device') {
      out.code = s.deviceCode;
      out.open = 'Copy code and open page';
      out.warn = 'Only if you started this sign-in yourself. Whoever gave you this code gets in with your account.';
      out.note = 'Type the code on that page.';
    } else if (signin.kind === 'code') {
      out.note = 'The page shows a code when you have signed in.';
      // (boxed: its message box is what takes text now, whatever stands above it.)
      if (s.agent && s.boxed) out.note += ' From here the agent would get it as a message.';
      else if (s.agent && !takesCode(s.agent, signin.host)) out.note += ' Paste it in the terminal itself.';
      else out.field = { label: 'Code from the page', placeholder: 'Paste the code', send: 'Send' };
    } else {
      out.command = s.hint || null;
      const copy = `copy its whole address${at.android ? ' (tap the address bar, or hold it, then copy)' : ''}`;
      const back = at.local ? 'Afterwards this page goes back to the computer the terminal is on.' : `Afterwards this page tries to reach the computer, which ${me} can't.`;
      // Nothing to compare: the server would refuse to pass it on.
      if (!signin.state) out.note = `${back} This sign-in can't be passed on from here.`;
      else {
        out.note = `${back} ${at.local ? 'If it can\'t be reached' : 'When it says that it can\'t be reached'}, ${copy} and paste it here.`;
        const { host, port } = signin.callback;
        out.field = { label: 'Address of the page that can\'t be reached', placeholder: `http://${host.includes(':') ? `[${host}]` : host}:${port}/…`, send: 'Pass on' };
      }
    }
    if (s.wantsEnter) out.note += signin.kind === 'device' ? ' Then press Enter in the terminal, so that it goes on.' : ' The program also waits for Enter in the terminal.';
    return out;
  }

  // Over the terminal itself: at the top or the bottom, wherever the line with
  // the cursor is not. All in px. -> { top: bool, room: how high it may be }
  function besideCursor({ height, cursorTop, cursorBottom, card, gap = 8, typing }) {
    if (typing) return { top: true, room: height - 2 * gap }; // the keyboard comes from below
    const above = cursorTop - 2 * gap, below = height - cursorBottom - 2 * gap;
    const top = card <= above || above >= below;
    return { top, room: Math.max(0, top ? above : below) };
  }

  // All of the card, or one line that says where and has a button for the rest?
  // room: px it can have; more: that button was pressed; using: its field is in
  // use, which must not go away under the hand.
  // -> { little: there is no room, short: so it is the line, more }
  function fold({ room, more, using }) {
    const little = room < ROOM;
    // (With room again the button has done its work: the next keyboard folds it.)
    return { little, short: little && !more && !using, more: more && (little || using) };
  }

  // el: #signin-card. deps:
  //   window()       -> { session, index, uid }, the open one, or null
  //   screen()       -> { lines, cols, rows, atPrompt, full }, or null: can't be
  //                     read now. full: a full-screen program (an editor, a pager)
  //   front()        -> { shell: the shell is known to be in front, agent: id of
  //                     the one that is, or null, program: something else is known
  //                     to be, sure: false while that may be old, away: true
  //                     while what is drawn may be of one it has not heard of,
  //                     id: of the job in front, or null (Watch.news) }
  //   opened()       -> the address its program gave to $BROWSER, or null
  //   text(window, cols) -> the window's text as the server has it, from further
  //                     back than this screen goes, or null; left out: no use
  //   online()       is the screen up to date?
  //   post(url, body) -> { ok, json }
  //   copy(text, done, failed), toast(text), command(text), at: see words()
  //   place()        it has another size, or went. Calls fold() for its form.
  class SigninCard {
    constructor(el, deps) {
      Object.assign(this, { el, deps, watch: new Watch(), now: null, held: null, busy: false, timer: 0, cost: 0, more: false, short: false, asked: false, farAt: '', farTimer: 0, turn: 0 });
      this.$ = Object.fromEntries([...el.querySelectorAll('[data-si]')].map((e) => [e.dataset.si, e]));
      const { field, form, open } = this.$;
      form.addEventListener('submit', (e) => { e.preventDefault(); this.send(); });
      open.addEventListener('click', () => {
        const s = this.now;
        // (The page opens either way.)
        if (s && s.deviceCode) deps.copy(s.deviceCode, () => this.say('Code copied.'), () => this.say('Could not copy. Type the code.'));
      });
      field.addEventListener('input', () => { if (field.value) this.say(''); });
      // (Later: it also loses the focus while it is being moved.)
      for (const ev of ['focus', 'blur']) field.addEventListener(ev, () => setTimeout(() => { deps.place(); this.keepField(); }, 0));
    }

    // A tap on one of its buttons (the page keeps the focus where it is).
    press(b) {
      const s = this.now, what = b.dataset.si;
      if (!s) return;
      if (what === 'close') { this.watch.dismiss(); this.show(null); }
      else if (what === 'show') {
        this.more = this.short;
        if (!this.more) this.$.field.blur(); // (it would keep it open)
        this.deps.place();
        if (this.more) this.el.scrollTop = 0;
      }
      else if (what === 'copy') this.deps.copy(s.signin.url, () => this.deps.toast('Link copied'), () => this.deps.toast('Could not copy the link.'));
      else if (what === 'send') this.send();
      else if (what === 'command') this.deps.command(words(s).command);
      else if (what === 'yes') this.passOn();
      else if (what === 'no') { this.drop(); this.say('Nothing was sent.'); }
    }

    using() {
      return this.busy || !!this.held || !!this.$.field.value || this.$.field === this.el.ownerDocument.activeElement;
    }

    // room: how high it can be, where it is. asks: with an agent's question
    // there, that can't be answered while this is open. It goes first: then only
    // a field that has the focus keeps this open, and what was typed waits in it.
    // -> is it the line?
    fold(room, asks = false) {
      const { field, kept } = this.$, focus = field === this.el.ownerDocument.activeElement;
      if (asks && !this.asked) this.more = false;
      this.asked = asks;
      const using = asks ? focus : this.using(), f = fold({ room, more: this.more, using });
      this.more = f.more;
      this.short = f.short;
      this.el.classList.toggle('signin-short', f.short);
      const b = this.$.show;
      b.hidden = !f.little || (using && !f.short && !asks); // (nothing to fold while it is typed in)
      b.textContent = f.short ? 'Show' : 'Less';
      b.setAttribute('aria-expanded', String(!f.short));
      kept.hidden = !f.short || !(field.value || this.held);
      return f.short;
    }

    // Reads the screen again. Called when something was drawn (index.html), never
    // by a clock of its own, but for a card that is about to go.
    look() {
      clearTimeout(this.timer);
      this.timer = 0;
      const win = this.deps.window();
      if (!win) { this.reset(); return; }
      if (this.now && this.now.uid !== win.uid) this.show(null); // before anything of the new one is read
      const scr = this.deps.screen(), { shell, agent = null, program, sure, away, id = null } = this.front();
      // Another job since: what was asked about the last one is not this one's.
      if (this.watch.news({ uid: win.uid, front: id, now: Date.now() }) || shell) { this.turn++; clearTimeout(this.farTimer); }
      // Nobody waits then, whatever is left on the screen.
      if (shell) this.show(null);
      if (!scr) { // scrolled back
        if (shell) this.watch.clear(); else if (this.watch.isEnded(this.now, win.uid)) this.show(null);
        return;
      }
      const wide = `${win.uid}\n${scr.cols}`;
      if (shell) this.farAt = wide; // what comes from here on is seen here
      const t0 = root.performance ? root.performance.now() : 0;
      const D = detect();
      // Most screens have no address on them: that is seen at once.
      const some = scr.lines.some((l) => l.includes('https://') || l.includes('github.com'));
      if (shell) {
        const of = this.deps.opened ? fromUrl(this.deps.opened()) : null;
        const all = [...(some ? allOn(scr.lines, scr.cols) : []), ...(of ? [endOf(of)] : [])];
        if (id && !away) this.watch.saw(all, Date.now(), true);
        this.watch.atShell({ uid: win.uid, all, now: Date.now(), sure: sure !== false });
        return;
      }
      let found = some ? D.findSignin(scr.lines, scr.cols, { atPrompt: scr.atPrompt }) : null;
      if (found && (!found.signin || scr.full())) found = null;
      const url = this.deps.opened ? this.deps.opened() : null;
      let opened = url ? fromUrl(url) : null;
      if (opened && opened.signin.kind === 'code' && !D.asksCode(scr.lines)) opened = null; // nowhere to put it
      const s = this.watch.step({
        found, opened, uid: win.uid, rows: scr.rows, busy: this.using(), now: Date.now(),
        over: ({ url: of }) => D.isOver(scr.lines, scr.cols, { atPrompt: scr.atPrompt, url: of }),
        still: (marks) => stands(scr.lines, marks),
      });
      if (id && !away) this.watch.saw([...(some ? allOn(scr.lines, scr.cols) : []), ...(s ? [endOf(s)] : [])], Date.now());
      this.show(s && { ...s, agent });
      if (s) this.deps.place(); // the cursor may have come under it
      if (this.watch.goneAt) this.timer = setTimeout(() => this.look(), GONE_MS + 50);
      if (t0) this.cost = root.performance.now() - t0;
      // (One that is about to go may only have left this screen: asked before it does.)
      if ((!s || this.watch.goneAt) && program && this.deps.text && this.farAt !== wide && !scr.full()) {
        this.farAt = wide;
        clearTimeout(this.farTimer);
        this.farTimer = setTimeout(() => this.lookFar(win, scr.cols, this.turn), FAR_MS);
      }
    }

    // Started in a wider terminal, and then opened here: the address takes many
    // more rows, and the engine gives the page only the last ones. So once per
    // opening and per width, the same is looked for in what the server has.
    async lookFar(win, cols, turn) {
      const still = () => {
        const now = this.deps.window(), scr = this.deps.screen();
        const { program, away } = this.front();
        return now && now.uid === win.uid && scr && scr.cols === cols && program && !away && (!this.now || this.watch.goneAt) && !scr.full() ? scr : null;
      };
      if (!still()) { this.farAt = ''; return; } // scrolled back, say: at the next look
      let text = null;
      try { text = await this.deps.text(win, cols); } catch (_) { /* then there is none */ }
      const scr = text && turn === this.turn && still(); // (another window or program by now: not that one's)
      if (!scr) { if (turn === this.turn && this.front().away) this.farAt = ''; return; }
      const lines = String(text).slice(-MAX_FAR).replace(/\r/g, '').split('\n'), marks = marksOf(lines);
      const found = detect().findSignin(lines, cols, { atPrompt: scr.atPrompt });
      // (The end of it is on this screen, or it is no text of this window.)
      if (found && found.signin && stands(scr.lines, marks) && this.watch.fromFar({ found, uid: win.uid, marks })) this.look();
    }

    // A link was opened from the terminal or from the messages.
    tapped(url) {
      const win = this.deps.window();
      if (win && this.watch.tap(url, win.uid)) this.look();
    }

    // Short of room (the keyboard came up) the card scrolls: to its field, while
    // that is typed in.
    keepField() {
      const { field } = this.$, el = this.el;
      if (el.hidden || field !== el.ownerDocument.activeElement) return;
      const f = field.getBoundingClientRect(), c = el.getBoundingClientRect();
      if (f.bottom > c.bottom - 8) el.scrollTop += f.bottom - c.bottom + 8;
      else if (f.top < c.top) el.scrollTop -= c.top - f.top + 8;
    }

    // The code it asks for goes into this card's own field.
    asksCode() { return !!this.now && this.now.signin.kind === 'code' && !!words(this.now, this.deps.at).field; }

    front() { return (this.deps.front && this.deps.front()) || {}; }

    // From now on nobody says what is in front: the page goes to the background,
    // say. What was asked for meanwhile may be over when the answer is here.
    newsStops() {
      this.watch.newsStops(Date.now());
      this.lookAgain();
      this.turn++;
      clearTimeout(this.farTimer);
    }
    // The server's text is worth another look: on tmux a size that comes and goes
    // leaves the page with the end of it only.
    lookAgain() { this.farAt = ''; }

    reset() {
      clearTimeout(this.timer);
      this.timer = 0;
      this.newsStops(); // (of this window, until it is opened again)
      this.watch.clear();
      this.show(null);
    }

    // Forget what was pasted.
    drop() {
      this.$.field.value = '';
      this.held = null;
      clearTimeout(this.heldTimer);
      this.$.confirm.hidden = true;
      if (this.now) this.$.form.hidden = !words(this.now, this.deps.at).field;
      this.deps.place();
    }

    say(text) {
      const e = this.$.say;
      if (e.textContent === text) return;
      e.textContent = text;
      e.hidden = !text;
      this.deps.place();
    }

    show(s) {
      const was = this.now;
      this.now = s;
      if (!s && !was) return;
      const other = !s || !was || was.key !== s.key || was.uid !== s.uid;
      if (other) { this.more = false; this.drop(); this.say(''); this.setBusy(false); }
      if (!s) {
        this.el.hidden = true;
        this.sig = '';
        for (const k of ['host', 'code']) this.$[k].textContent = '';
        this.$.open.removeAttribute('href');
        this.deps.place();
        return;
      }
      const w = words(s, this.deps.at), sig = JSON.stringify(w);
      if (sig === this.sig && !other) return;
      this.sig = sig;
      const $ = this.$;
      this.el.hidden = false; // before the text goes in: then a screen reader says it
      $.host.textContent = w.host;
      this.el.setAttribute('aria-label', `Sign in at ${w.host}`);
      $.code.textContent = w.code || '';
      $.code.hidden = !w.code;
      // Read letter by letter, not as a word.
      $.code.setAttribute('aria-label', `Code: ${(w.code || '').split('').join(' ')}`);
      $.warn.textContent = w.warn;
      $.warn.hidden = !w.warn;
      $.open.href = w.url;
      $.open.textContent = w.open;
      $.note.textContent = w.note;
      $.note.hidden = !w.note;
      $.form.hidden = !w.field || !!this.held;
      if (w.field) {
        $.field.setAttribute('aria-label', w.field.label);
        $.field.placeholder = w.field.placeholder;
        $.send.textContent = w.field.send;
      } else $.field.value = '';
      $.command.hidden = !w.command;
      $.name.textContent = w.command || '';
      if (other) this.el.scrollTop = 0; // where the last one was scrolled to, its button is and not its name
      this.deps.place();
    }

    setBusy(on) {
      this.busy = on;
      for (const k of ['send', 'yes']) { this.$[k].disabled = on; this.$[k].setAttribute('aria-busy', String(on)); }
    }

    send() {
      const s = this.now, text = this.$.field.value.trim();
      if (!s || this.busy) return;
      if (!text) { this.say(s.signin.kind === 'code' ? 'Paste the code here first.' : 'Paste the address here first.'); return; }
      if (!this.deps.online()) { this.say('Not connected yet: nothing was sent.'); return; }
      if (s.signin.kind === 'code') this.sendCode(s, text);
      else if (s.signin.kind === 'loopback') { this.drop(); this.passOn(text); }
    }

    // The window it was found in, by its number now; null if another is open.
    mine(s) {
      const win = this.deps.window();
      return win && win.uid === s.uid ? win : null;
    }

    async sendCode(s, code) {
      this.drop();
      // Somebody else's text, or half a page: not into a program as one line.
      if (code.length > MAX_CODE || !/^[\x21-\x7e]+$/.test(code)) { this.say('This is not a code: there are spaces or other characters in it.'); return; }
      // Does it still ask? A shell would run it. (The server looks again, at what
      // runs there: lib/signin-code.js.)
      const win = this.mine(s), scr = this.deps.screen();
      if (!win) return;
      if (!scr) { this.say('The terminal is scrolled back. Go to its end, then paste the code again.'); return; }
      const D = detect();
      if (this.front().shell || scr.atPrompt || D.isOver(scr.lines, scr.cols, { url: s.signin.url }) || !D.asksCode(scr.lines)) { this.say('Nothing asks for a code now, so it was not sent. Start the sign-in again.'); return; }
      this.setBusy(true);
      this.say('Sending…');
      const r = await this.ask(`/api/paste/${encodeURIComponent(win.session)}/${encodeURIComponent(win.index)}`, {
        text: code, submit: true, uid: s.uid, signinCode: true, host: s.signin.host,
      });
      this.answer(s, r.ok ? 'Sent. The terminal shows the result.' : r.error || 'No answer from Hearthbay. Look at the terminal, or paste it again.');
    }

    // text: what was pasted; left out: what waited for the yes.
    async passOn(text) {
      const s = this.now, held = this.held;
      const url = text || (held && held.text);
      this.drop();
      const win = s && this.mine(s);
      if (!win || !url || this.busy) return;
      this.setBusy(true);
      this.say('Passing on…');
      const r = await this.ask(`/api/signin/callback/${encodeURIComponent(win.session)}/${encodeURIComponent(win.index)}`, {
        url, uid: s.uid, ...(text ? {} : { confirmPort: held.port }),
      });
      // (Also after a yes: another program has the port since, say.)
      if (r.code === 'CONFIRM' && this.now && this.now.key === s.key && this.now.uid === s.uid && r.port === s.signin.callback.port) {
        this.setBusy(false);
        this.held = { text: url, port: r.port };
        this.heldTimer = setTimeout(() => { this.drop(); this.say('Nothing was sent.'); }, CONFIRM_MS);
        this.$.form.hidden = true;
        this.$.confirm.hidden = false;
        this.$.yes.textContent = `Pass on to port ${r.port}`;
        this.say(r.error);
        return;
      }
      // Not "signed in": only the program knows that.
      this.answer(s, r.ok ? 'Passed on. The terminal shows the result.' : r.error || 'No answer from Hearthbay. Look at the terminal, or paste it again.');
    }

    // -> { ok, error?, code?, port? }. An error of the network says nothing that
    // is worth repeating, and may quote what was sent.
    async ask(url, body) {
      try {
        const { ok, json } = await this.deps.post(url, body);
        return { ok, error: json && typeof json.error === 'string' ? json.error.slice(0, 400) : '', code: json && json.code, port: json && json.port };
      } catch (_) { return { ok: false, error: '' }; }
    }

    // The card may have gone meanwhile: the program was quicker than its answer.
    answer(s, text) {
      if (this.now && this.now.key === s.key && this.now.uid === s.uid) {
        this.setBusy(false);
        this.say(text);
        if (this.short) this.deps.toast(text); // folded meanwhile: it isn't seen there
      } else if (this.mine(s)) this.deps.toast(text);
    }
  }

  return { SigninCard, Watch, fromUrl, words, besideCursor, fold, marksOf, stands, keyOf, endOf, allOn, takesCode, GONE_MS, STALE_MS, TOLD_MS, FAR_MS, MAX_ENDED, ROOM };
});
