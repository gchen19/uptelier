// Files an agent mentions (#144): links in the chat, in the terminal, and the
// row of cards under a message.
//
// The finders (chat-view.js, claude-chat.js) mark everything that may be a
// file. Here the server is asked which of them exist, for the messages near
// the screen only, and just those become links. What is known is applied as
// soon as an element appears, before it is painted: the last lines are redrawn
// with every bit of output, and would flicker otherwise.
//
// What a relative name means depends on the folder the agent was in when it
// wrote it. A message knows (refPlace, set by claude-chat.js); for text of a
// screen the server looks it up (server.js, agentPlace).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthLinks = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const OLD_MS = 15000;     // a missing file may be about to be written
  const OLD_HIT_MS = 60000; // and one that was there may be gone
  const PENDING_MS = 1500;  // the server is still reading the project
  const MAX_STATES = 5000;
  const MAX_ASK = 100;      // paths in one request
  const MAX_ASK_CHARS = 40000; // the server takes 256 KB, and "基" is three bytes
  const finder = () => (typeof self !== 'undefined' && self.HearthChat) || null;

  // --- which of them exist ---------------------------------------------------
  // ask(window, groups) -> Promise of the server's groups, or null when it did
  // not answer; { off: true } when files can't be opened at all.
  class LinkStates {
    constructor({ ask, window: win, changed, now = Date.now }) {
      Object.assign(this, { ask, win, changed, now });
      this.known = new Map();  // window, place and path -> { ok, ..., at }
      this.wanted = new Map(); // the same -> { win, place, path }
      this.busy = false;
      this.waiting = [];       // resolve functions of settle()
      this.unsure = 0;
    }

    _key(path, place) {
      return `${this.win()}\n${place ? `${place.from || ''}\n${(place.near || []).join('\n')}\n${(place.own || []).join('\n')}` : '-'}\n${path}`;
    }

    // What is known about a path, however old: { ok, ... } or null.
    get(path, place) { return this.known.get(this._key(path, place)) || null; }

    // Have it looked up, unless that was done just now.
    want(path, place) {
      if (!this.win()) return;
      const key = this._key(path, place);
      const v = this.known.get(key);
      if (v && this.now() - v.at < (v.pending ? PENDING_MS : v.ok ? OLD_HIT_MS : OLD_MS)) return;
      if (this.wanted.size < 1000) this.wanted.set(key, { win: this.win(), path, place: place ? { from: place.from || '', near: (place.near || []).slice(0, 16), ...(place.own ? { own: place.own.slice(0, 16) } : {}) } : null });
    }

    // Was the server still reading the project when it answered last?
    pending() { return this.unsure > this.now() - 10000; }

    async send() {
      if (this.busy) return;
      this.busy = true;
      try {
        while (this.wanted.size) {
          const win = this.win();
          const groups = new Map();
          const keys = [];
          let size = 0;
          for (const [key, w] of this.wanted) {
            if (w.win !== win) { this.wanted.delete(key); continue; } // left meanwhile
            const g = JSON.stringify(w.place);
            size += w.path.length + (groups.has(g) ? 0 : g.length);
            if (size > MAX_ASK_CHARS && keys.length) break;
            if (!groups.has(g)) { if (groups.size >= 50) continue; groups.set(g, { ...(w.place || {}), paths: [], about: true }); }
            const { paths } = groups.get(g);
            keys.push([key, groups.get(g), paths.push(w.path) - 1]);
            if (keys.length >= MAX_ASK) break;
          }
          if (!keys.length) break;
          const list = [...groups.values()];
          const got = await this.ask(win, list);
          const at = this.now();
          let news = false;
          if (this.known.size > MAX_STATES) for (const k of [...this.known.keys()].slice(0, MAX_STATES / 2)) this.known.delete(k);
          for (const [key, g, i] of keys) {
            this.wanted.delete(key);
            const was = this.known.get(key);
            let v;
            if (got && got.off) v = { ok: false, at: at + 1e9 };
            else if (got) v = { ...((got[list.indexOf(g)] || {})[g.paths[i]] || { ok: false }), at };
            else v = was ? { ...was, at } : { ok: false, pending: true, at }; // no answer: later
            this.known.set(key, v);
            if (v.pending && got) this.unsure = at;
            news = news || !was || was.ok !== v.ok || was.pending !== v.pending || was.mtime !== v.mtime || was.path !== v.path;
          }
          if (news) this.changed();
          if (!got) break;
        }
      } finally {
        this.busy = false;
        for (const f of this.waiting.splice(0)) f();
      }
    }

    // Resolves once all of these are known, or after a while without.
    async settle(paths, place) {
      const open = () => paths.filter((p) => { const v = this.get(p, place); return !v || v.pending; });
      for (let round = 0; round < 3 && open().length; round++) {
        if (round) await new Promise((r) => setTimeout(r, PENDING_MS));
        for (const p of open()) this.want(p, place);
        await Promise.race([
          this.busy ? new Promise((r) => { this.waiting.push(r); }).then(() => this.send()) : this.send(),
          new Promise((r) => setTimeout(r, 4000)),
        ]);
      }
    }
  }

  // Of candidates that may overlap: the longest that exist, then the rest that
  // don't touch those. longer: sorted, longest first. state(path) -> { ok }.
  // A longer one that is not known yet hides nothing.
  // Of a piece of a path that was broken at the edge of the screen: the path if
  // it exists, else what the piece says by itself.
  function pickLinks(found, longer, state) {
    const out = [];
    const free = (x) => !out.some((o) => o.from < x.to && x.from < o.to);
    const there = (x) => { const v = state(x.path); return !!v && v.ok; };
    for (const x of longer) if (free(x) && !found.some((f) => f.tree && f.from < x.to && x.from < f.to) && there(x)) out.push(x);
    for (const x of found) {
      const v = x.own && state(x.path);
      const y = v && !v.ok && !v.pending && there(x.own) ? x.own : x;
      if (free(y)) out.push(y);
    }
    return out.sort((a, b) => a.from - b.from);
  }

  // --- the DOM ---------------------------------------------------------------
  // The text of a block with the nodes it is made of.
  function readBlock(el) {
    const doc = el.ownerDocument;
    const walk = doc.createTreeWalker(el, 5 /* elements and text */);
    const nodes = [];
    let text = '';
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (n.nodeType === 3) { nodes.push({ node: n, from: text.length }); text += n.data; } else if (n.nodeName === 'BR') text += '\n';
    }
    return { text, nodes };
  }
  const spanOf = (block, el) => {
    const own = block.nodes.filter((n) => el.contains(n.node));
    if (!own.length) return null;
    const last = own[own.length - 1];
    return { from: own[0].from, to: last.from + last.node.data.length };
  };
  // Names the finder's words cut in two, and code that is one name.
  function blockCandidates(el, block) {
    const out = [];
    for (const c of el.nodeName === 'CODE' ? [] : el.querySelectorAll('code:not(.file-link)')) {
      const p = c.textContent;
      const s = p.length <= 300 && /^[^\s-][^\n]*$/.test(p) && !/^[\d.,\s]+$|:\/\//.test(p) && /[\p{L}\p{N}]/u.test(p) && spanOf(block, c);
      if (s) out.push({ ...s, path: p });
    }
    for (const x of finder().findLonger(block.text)) if (!out.some((o) => o.from === x.from && o.to === x.to)) out.push(x);
    return out.sort((a, b) => (b.to - b.from) - (a.to - a.from));
  }
  // Make [from, to) of a block a link; the links in it are part of it now.
  function wrap(el, x) {
    const block = readBlock(el);
    for (const a of el.querySelectorAll('a')) {
      const s = spanOf(block, a);
      if (!s || s.to <= x.from || s.from >= x.to) continue;
      if (s.from < x.from || s.to > x.to || a.dataset.label || a.dataset.tree || !a.classList.contains('file-link')) return null;
    }
    const at = (pos, end) => block.nodes.find((n) => (end ? n.from < pos && pos <= n.from + n.node.data.length : n.from <= pos && pos < n.from + n.node.data.length));
    const s = at(x.from), e = at(x.to, true);
    if (!s || !e) return null;
    const range = el.ownerDocument.createRange();
    range.setStart(s.node, x.from - s.from);
    range.setEnd(e.node, x.to - e.from);
    const a = el.ownerDocument.createElement('a');
    a.className = 'file-link';
    a.href = '#';
    a.dataset.path = x.path;
    a.appendChild(range.extractContents());
    for (const inner of a.querySelectorAll('a')) inner.replaceWith(...inner.childNodes);
    range.insertNode(a);
    for (const empty of [a.previousSibling, a.nextSibling]) if (empty && empty.nodeName === 'A' && !empty.textContent) empty.remove();
    return a;
  }

  const KINDS = {
    image: 'Image', svg: 'Image', model: '3D model', mesh: '3D model', cad: '3D model', ecad: 'Board', dxf: 'Drawing', gcode: 'Toolpath',
    gerber: 'Board layers', layout: 'Chip layout', wave: 'Waveform', netlist: 'Netlist', floorplan: 'Floorplan', plot: 'Plot', pdf: 'PDF', slides: 'Slides',
    doc: 'Document', table: 'Table', markdown: 'Document', notebook: 'Notebook', report: 'Report', media: 'Audio or video',
  };
  const kindOf = (v) => {
    const what = KINDS[v.kind === 'view' ? v.viewer : v.kind] || '';
    return what && /sch$/i.test(v.path || '') ? 'Schematic' : what && /\.lyrdb$/i.test(v.path || '') ? 'Rule check' : what;
  };
  const CARDS = 4;
  const THUMB_MAX = 4e6; // a picture bigger than this is not fetched for a thumbnail

  // o: { box, lists() -> containers whose children stack downwards, live,
  //      cols() -> width of the terminal,
  //      states, icon(kind, viewer) -> html, ago(time) -> text, thumb(state) -> url,
  //      atEnd() -> the end is being followed }
  class ChatLinks {
    constructor(o) {
      Object.assign(this, o);
      this.timer = 0;
      this.blocks = new WeakMap(); // block -> its candidates, or null
      this.lines = new Map();      // text of a live line -> its candidates
      this.box.addEventListener('scroll', () => this.soon(150), { passive: true });
      this.box.addEventListener('toggle', () => this.soon(0), true); // a tool call opened
    }

    placeOf(el) {
      for (let n = el; n && n !== this.box; n = n.parentNode) if (n.refPlace) return n.refPlace;
      return null;
    }

    apply(a, v) {
      const ok = v.ok ? '1' : '0';
      if (a.dataset.ok === ok) return;
      a.dataset.ok = ok;
      const code = a.nodeName === 'CODE'; // no link of its own: say what it is
      if (v.ok) {
        a.dataset.kind = v.outside ? 'outside' : v.html ? 'html' : v.type === 'dir' ? 'dir' : v.kind;
        a.removeAttribute('aria-disabled');
        a.removeAttribute('tabindex');
        if (code) { a.tabIndex = 0; a.setAttribute('role', 'link'); }
      } else {
        a.setAttribute('aria-disabled', 'true');
        if (code) { a.removeAttribute('tabindex'); a.removeAttribute('role'); } else a.tabIndex = -1;
      }
    }

    // After every change of the chat, before it is painted. added: the elements
    // that are new. Only those are gone through: a long conversation has ten
    // thousand links, and this runs with every key that is typed.
    mark(added) {
      for (const el of added) {
        if (el.nodeType !== 1 || !el.isConnected) continue;
        if (el.matches('.file-link:not([data-ok])')) this.known(el, this.placeOf(el));
        for (const a of el.querySelectorAll('.file-link:not([data-ok])')) this.known(a, this.placeOf(a));
      }
      if (finder() && this.live.firstChild && this.live.offsetParent) {
        for (const l of this.live.children) {
          const text = l.textContent;
          if (!/[ ,;=@]/.test(text) || !/[.\\/]/.test(text)) continue;
          let list = this.lines.get(text);
          if (!list) {
            if (this.lines.size > 400) this.lines.clear();
            this.lines.set(text, list = finder().findLonger(text));
          }
          if (list.length) this.wrapKnown(l, list, null);
        }
        this.across([...this.live.children], false);
      }
      this.soon(120);
    }

    // Mark a link as far as it is known. The piece of a broken path that turned
    // out to be none is asked for by itself.
    known(a, place) {
      let v = this.states.get(a.dataset.path, place);
      if (v && !v.pending && !v.ok && a.dataset.own) {
        a.dataset.path = a.dataset.own;
        delete a.dataset.own;
        delete a.dataset.ok;
        v = this.states.get(a.dataset.path, place);
      }
      if (v && !v.pending) this.apply(a, v);
    }

    // Names with a space that go on in the next line of a screen.
    across(lines, ask) {
      const hits = finder().crossLonger(lines.map((l) => l.textContent), this.cols());
      hits.forEach((list, i) => {
        if (!list.length) return;
        if (ask) for (const x of list) this.states.want(x.path, null);
        this.wrapKnown(lines[i], list.sort((a, b) => b.path.length - a.path.length), null);
      });
    }

    wrapKnown(el, list, place) {
      for (const x of pickLinks([], list, (p) => this.states.get(p, place))) {
        if ([...el.querySelectorAll('.file-link')].some((a) => a.dataset.path === x.path && a.textContent.length >= x.to - x.from)) continue;
        const a = wrap(el, x);
        if (a) this.apply(a, this.states.get(x.path, place));
      }
    }

    // Look again in ms, or sooner if that was planned already.
    soon(ms) {
      const at = Date.now() + ms;
      if (this.timer && this.due <= at) return;
      clearTimeout(this.timer);
      this.due = at;
      this.timer = setTimeout(() => { this.timer = 0; this.look(); }, ms);
    }

    // The messages and lines on the screen and one screen around it: found by
    // halving, as a conversation can have thousands.
    near() {
      const out = [];
      const add = (list) => { for (const e of this.inView(list.children, 400)) if (e.classList.contains('cc-turn')) add(e); else out.push(e); };
      for (const l of this.lists()) if (l && l.offsetParent && l.firstElementChild) add(l);
      return out;
    }
    inView(kids, most) {
      const out = [];
      const view = this.box.getBoundingClientRect();
      if (!view.height) return out;
      const top = view.top - view.height, bottom = view.bottom + view.height;
      let lo = 0, hi = kids.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (kids[m].getBoundingClientRect().bottom < top) lo = m + 1; else hi = m; }
      for (; lo < kids.length && out.length < most && kids[lo].getBoundingClientRect().top <= bottom; lo++) out.push(kids[lo]);
      return out;
    }

    look() {
      if (!finder() || !this.states.win()) return;
      const items = this.near();
      // The live screen also while the conversation is in front of it: it is
      // small, and nothing in it changes when it is shown.
      for (const a of this.live.querySelectorAll('.file-link:not([data-ok])')) this.known(a, this.placeOf(a));
      for (const el of items) {
        // Code blocks, commands, and what a tool printed once it is unfolded.
        for (const c of el.querySelectorAll('.cc-code code, .cc-tool-sum, .cc-tool[open] pre')) this.linkCode(c);
        if (el.matches('.cc-tool[open]')) for (const c of el.querySelectorAll('pre')) this.linkCode(c);
        const place = this.placeOf(el);
        let blocks = el.matches('.chat-line') ? [el] : el.querySelectorAll('p, li, td, th, h3, h4, h5, h6, .cc-code code, .cc-tool-sum, .cc-tool[open] pre, :scope[open] pre');
        const huge = blocks.length > 100; // a message of a thousand lines: only what is near of it
        if (huge) blocks = this.inView(blocks, 400);
        for (const part of huge ? blocks : [el]) {
          for (const a of part.querySelectorAll('.file-link')) {
            this.known(a, place);
            this.states.want(a.dataset.path, place);
          }
        }
        for (const b of blocks) {
          let list = this.blocks.get(b);
          if (list === undefined) {
            list = blockCandidates(b, readBlock(b));
            this.blocks.set(b, list.length ? list : null);
          }
          if (!list || !list.length) continue;
          for (const x of list) this.states.want(x.path, place);
          this.wrapKnown(b, list, place);
        }
      }
      const lines = items.filter((el) => el.matches('.chat-line'));
      for (const p of new Set(lines.map((l) => l.parentNode))) this.across(lines.filter((l) => l.parentNode === p), true);
      const rows = items.filter((el) => el.matches('.cc-text')).map((el) => this.cards(el)).filter(Boolean);
      if (rows.length) this.hold(items, () => { for (const put of rows) put(); });
      if (this.states.wanted.size) this.states.send();
      if (this.states.pending()) this.soon(PENDING_MS + 100);
    }

    linkCode(el) {
      if (el._linked) return;
      el._linked = true;
      const text = el.textContent;
      if (el.querySelector('a') || !/[.\\/]/.test(text)) return;
      const html = finder().linkText(text.slice(0, 200000));
      if (text.length <= 200000 && html.includes('<a ')) el.innerHTML = html;
    }

    // What is being read stays where it is: rows that come or go above the
    // window move the text, so scroll by as much. All at once, as every look at
    // where something is makes the browser lay out the whole conversation.
    hold(items, change) {
      const end = this.atEnd();
      const top = this.box.getBoundingClientRect().top;
      const mark = !end && items.find((el) => el.getBoundingClientRect().bottom > top);
      const was = mark && mark.getBoundingClientRect().top;
      change();
      if (end) this.box.scrollTop = this.box.scrollHeight;
      else if (mark) {
        const by = mark.getBoundingClientRect().top - was; // what the browser did not do by itself
        if (by) this.box.scrollTop += by;
      }
    }

    // The files to look at that a message names, as a row under it.
    // -> what puts it there, or null if it is as it should be
    cards(el) {
      const place = this.placeOf(el);
      const files = new Map();
      for (const a of el.querySelectorAll('.file-link[data-ok="1"]')) {
        if (files.size >= 50) break;
        const v = this.states.get(a.dataset.path, place);
        if (v && v.ok && v.type === 'file' && !v.choices && !v.outside && kindOf(v) && !files.has(v.path)) files.set(v.path, { ref: a.dataset.path, v });
      }
      const sig = [...files.values()].map((f) => `${f.v.path}\0${f.v.mtime}`).join('\n');
      const had = el.nextElementSibling && el.nextElementSibling.classList.contains('cc-files') ? el.nextElementSibling : null;
      if ((el._cards || '') === sig) {
        if (had) [...files.values()].forEach(({ v }, i) => { const s = had.querySelectorAll('.cc-file-sub')[i]; if (s && s.textContent !== this.about(v)) s.textContent = this.about(v); });
        return null;
      }
      const row = files.size ? this.cardRow([...files.values()], place, had && had.classList.contains('cc-files-all')) : null;
      return () => {
        const focus = had && had.contains(had.ownerDocument.activeElement) ? [...had.querySelectorAll('button')].indexOf(had.ownerDocument.activeElement) : -1;
        if (had) had.remove();
        if (row) el.after(row);
        if (row && focus >= 0) { const b = row.querySelectorAll('button')[focus]; if (b) b.focus({ preventScroll: true }); }
        el._cards = sig;
      };
    }

    about(v) { return kindOf(v) + (v.mtime ? ` · ${this.ago(v.mtime)}` : ''); }

    cardRow(files, place, all) {
      const doc = this.box.ownerDocument;
      const make = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
      const row = make('ul', 'cc-files' + (all ? ' cc-files-all' : ''));
      row.refPlace = place;
      row.setAttribute('aria-label', files.length === 1 ? 'File in this message' : 'Files in this message');
      files.slice(0, 50).forEach(({ ref, v }, i) => {
        // Characters that can't be seen, or that turn a name around, are spelled out.
        const name = this.shown(v.path.split(v.path[0] === '/' ? '/' : /[\\/]/).pop());
        const li = make('li', i >= CARDS ? 'cc-file-more' : '');
        const b = make('button', 'cc-file');
        b.type = 'button';
        b.dataset.file = ref;
        b.title = this.shown(v.path);
        const pic = make('span', 'cc-file-pic');
        pic.setAttribute('aria-hidden', 'true');
        pic.innerHTML = this.icon(v.kind, v.viewer);
        if ((v.kind === 'image' || v.viewer === 'svg') && v.size <= THUMB_MAX) {
          const img = make('img');
          img.alt = '';
          img.loading = 'lazy';
          img.decoding = 'async';
          img.onload = () => pic.replaceChildren(img);
          img.src = this.thumb(v); // the icon stays when it can't be drawn
          img.className = 'cc-file-loading';
          pic.appendChild(img);
        }
        const text = make('span', 'cc-file-text');
        text.append(make('span', 'cc-file-name', name), make('span', 'cc-file-sub', this.about(v)));
        b.append(pic, text);
        li.appendChild(b);
        row.appendChild(li);
      });
      if (files.length > CARDS && !all) {
        const li = make('li', 'cc-files-rest');
        const b = make('button', 'cc-files-btn', `${files.length - CARDS} more`);
        b.type = 'button';
        b.setAttribute('aria-label', `Show ${files.length - CARDS} more files`);
        b.addEventListener('click', () => {
          row.classList.add('cc-files-all');
          li.remove();
          const next = row.querySelector('.cc-file-more button');
          if (next) next.focus({ preventScroll: true });
        });
        li.appendChild(b);
        row.appendChild(li);
      }
      return row;
    }
  }

  // --- the terminal ----------------------------------------------------------
  // o: { term, states, open(link, event), layer: element over the terminal for
  //      the lines under links on a touch screen }
  // The same finders and the same check. With a mouse: xterm's own link
  // provider. With a finger there is no hover to show what is a link, so those
  // are underlined all the time, and tap() finds the one under it.
  class TermLinks {
    constructor(o) {
      Object.assign(this, o);
      this.boxes = [];
      this.timer = 0;
      const { term } = this;
      const pressed = (e) => {
        if (e && e.button) return false;
        if (term.hasSelection()) return false; // the end of selecting text
        // A program that reads the mouse gets the click itself.
        const m = term.modes && term.modes.mouseTrackingMode;
        return !m || m === 'none' || !!(e && (e.ctrlKey || e.metaKey));
      };
      this.subs = [
        term.registerLinkProvider({ provideLinks: (y, cb) => { this.provide(y - 1, pressed).then(cb, () => cb(undefined)); } }),
        term.onRender(() => {
          this.soon();
          // xterm keeps the links of the row and cell the mouse was last in, also
          // when other text has come there since. Make it ask again.
          const lf = term._core && term._core.linkifier;
          if (lf && lf._activeLine !== undefined && !lf._currentLink) { lf._activeLine = -1; lf._lastBufferCell = undefined; }
        }),
        term.onScroll(() => { this.clear(); this.soon(); }),
      ];
      // Links a program printed as such (OSC 8). xterm asks before it opens
      // those by itself; ours go the way of all others.
      term.options.linkHandler = {
        allowNonHttpProtocols: true,
        activate: (e, uri) => {
          if (!pressed(e)) return;
          if (/^https?:\/\//i.test(uri)) this.open({ url: uri }, e);
          else if (finder() && finder().linkTarget(uri) && /^file:/i.test(uri)) this.open({ path: uri }, e);
        },
        hover: (e, uri) => this.hint(uri),
        leave: () => this.hint(''),
      };
    }

    dispose() {
      clearTimeout(this.timer);
      this.clear();
      for (const s of this.subs) { try { s.dispose(); } catch (_) {} }
      this.subs = [];
    }

    hint(text) {
      const el = this.term.element;
      const m = this.term.modes && this.term.modes.mouseTrackingMode;
      if (el) el.title = text && m && m !== 'none' ? `${text}\nCtrl+click opens it (Cmd on a Mac)` : text;
    }

    // The logical lines that rows [y0, y1) are part of, each with what may be a
    // link in it. A path the app broke at the edge of the screen goes on in the
    // next line, and a name in a tree belongs to a folder further up, so more
    // is read than is asked for.
    // -> [{ a, b: its rows, at: the cell of each character, text, found, longer }]
    lines(y0, y1) {
      const buf = this.term.buffer.active;
      const wrapped = (r) => finder().continues(buf, r);
      const start = (r) => { let n = 0; while (r > 0 && wrapped(r) && n++ < 100) r--; return r; };
      const end = (r) => { let n = 0; do r++; while (wrapped(r) && n++ < 100); return r; };
      if (!buf.getLine(y0)) return [];
      const rows = [];
      for (let r = start(y0); r < y1 && buf.getLine(r); r = end(r)) rows.push([r, end(r)]);
      const first = rows[0][0], last = rows[rows.length - 1][0];
      const text = (r) => { const l = buf.getLine(r); return l ? l.translateToString(true) : ''; };
      const inTree = finder().TREE_RE.test(text(first));
      for (let n = 0; rows[0][0] > 0 && first - rows[0][0] < 300 && n < (inTree ? 300 : 12); n++) {
        const r = start(rows[0][0] - 1);
        rows.unshift([r, rows[0][0]]);
        if (inTree && n >= 12 && !finder().TREE_RE.test(text(r))) break;
      }
      for (let n = 0; n < 12 && rows[rows.length - 1][1] - last < 300 && buf.getLine(rows[rows.length - 1][1]); n++) { const r = rows[rows.length - 1][1]; rows.push([r, end(r)]); }
      const spans = finder().screenSpans(this.term, buf, rows);
      const parts = rows.map(([a, b]) => finder().rowsCells(buf, a, b));
      const cross = finder().crossLonger(parts.map((p) => p.text), this.term.cols);
      return rows.map(([a, b], i) => {
        const { text: t, at } = parts[i];
        const fits = (x) => x.to <= at.length;
        return { a, b, at, text: t, found: spans[i].filter(fits),
          longer: a < first || a > last ? [] : finder().findLonger(t).concat(cross[i]).filter(fits).sort((x, y) => y.path.length - x.path.length) };
      }).filter((l) => l.a >= first && l.a <= last);
    }
    links(l) {
      return pickLinks(l.found, l.longer, (p) => this.states.get(p, null))
        .filter((x) => x.url || (this.states.get(x.path, null) || {}).ok);
    }
    // What has to be asked for before links() can tell.
    paths(l) { return l.found.concat(l.found.map((x) => x.own).filter(Boolean), l.longer).filter((x) => x.path).map((x) => x.path); }

    async provide(y, pressed) {
      const l = finder() && this.lines(y, y + 1)[0];
      if (!l) return undefined;
      const paths = this.paths(l);
      if (paths.length) await this.states.settle(paths, null);
      const out = this.links(l).map((x) => {
        const s = l.at[x.from], e = l.at[x.to - 1];
        return {
          range: { start: { x: s[0] + 1, y: s[1] + 1 }, end: { x: e[0] + 1, y: e[1] + 1 } },
          text: x.url || x.path,
          activate: (ev) => { if (pressed(ev)) this.open(x, ev); },
          hover: () => this.hint(x.url || x.path),
          leave: () => this.hint(''),
        };
      }).filter((x) => x.range.start.y <= y + 1 && x.range.end.y >= y + 1);
      return out.length ? out : undefined;
    }

    clear() { this.boxes = []; if (this.layer) this.layer.replaceChildren(); }
    soon() {
      if (this.timer || !this.touch()) return;
      this.timer = setTimeout(() => { this.timer = 0; this.draw(); }, 250);
    }
    touch() { return !!this.layer && !!this.layer.offsetParent && !(self.matchMedia && self.matchMedia('(hover: hover) and (pointer: fine)').matches); }

    // Lines under the links on screen; asks about what is new there.
    draw() {
      const { term, layer } = this;
      if (!finder() || !this.touch() || !this.subs.length) return;
      const screen = term.element && term.element.querySelector('.xterm-screen');
      if (!screen) return;
      const r = screen.getBoundingClientRect(), o = layer.getBoundingClientRect();
      const w = r.width / term.cols, h = r.height / term.rows;
      const top = term.buffer.active.viewportY;
      const buf = term.buffer.active;
      const cursor = buf.baseY + buf.cursorY;
      const boxes = [];
      const lines = this.lines(top, top + term.rows);
      for (const [i, l] of lines.entries()) {
        // Not the line being typed on: a tap there is for the keyboard, and a
        // prompt often holds the folder.
        if (cursor >= l.a && cursor < l.b) continue;
        for (const p of this.paths(l)) this.states.want(p, null);
        const next = lines[i + 1];
        for (const x of this.links(l)) {
          // The first half of a prompt that the app broke in two.
          if (next && l.b <= cursor && cursor < next.b && x.to === l.text.length && x.path && !l.text.endsWith(x.path)) continue;
          const rows = new Map(); // a wrapped link has a piece in each row
          for (let i = x.from; i < x.to; i++) {
            const [cx, cy] = l.at[i];
            if (!rows.has(cy)) rows.set(cy, [cx, cx]);
            rows.get(cy)[1] = cx;
          }
          for (const [cy, [c0, c1]] of rows) {
            if (cy < top || cy >= top + term.rows) continue;
            boxes.push({ link: x, left: r.left + c0 * w, top: r.top + (cy - top) * h, width: (c1 - c0 + 1) * w, height: h });
          }
        }
      }
      this.boxes = boxes;
      const sig = boxes.map((b) => [b.left, b.top, b.width].map(Math.round)).join(' ');
      if (sig !== layer.dataset.sig || layer.childElementCount !== boxes.length) {
        layer.dataset.sig = sig;
        layer.replaceChildren(...boxes.map((b) => {
          const d = layer.ownerDocument.createElement('i');
          d.style.cssText = `left:${b.left - o.left}px;top:${b.top - o.top}px;width:${b.width}px;height:${b.height}px`;
          return d;
        }));
      }
      if (this.states.wanted.size) this.states.send();
      if (this.states.pending() && !this.timer) this.timer = setTimeout(() => { this.timer = 0; this.draw(); }, PENDING_MS + 100);
    }

    // The link under a finger, or null. A row is smaller than a fingertip, so
    // the nearest one within half a row counts.
    tap(x, y) {
      this.draw(); // what is on the screen now
      let best = null, far = Infinity;
      for (const b of this.boxes) {
        const dx = Math.max(b.left - x, 0, x - b.left - b.width), dy = Math.max(b.top - y, 0, y - b.top - b.height);
        const d = Math.hypot(dx, dy);
        if (dx <= 10 && dy <= b.height / 2 && d < far) { best = b.link; far = d; }
      }
      return best;
    }
  }

  return { LinkStates, ChatLinks, TermLinks, pickLinks, kindOf, KINDS };
});
