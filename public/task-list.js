// What Claude Code has running in the background (its /tasks dialog: shells,
// agents), drawn as rows to look at and stop, with the messages still in view.
// Claude's own dialog stays in charge: what is shown is read off its screen,
// and a tap moves its highlight there first.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HearthTasks = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DOWN = '\x1b[B', UP = '\x1b[A', LEFT = '\x1b[D', ESC = '\x1b';
  const WAIT_MS = 2500;
  const STILL_MS = 120; // a repaint comes in pieces

  // Its upper edge, at times with a notice in it: " scroll wheel is sending … ▔".
  const EDGE = /^(?=.{12})(?:\s*[▔─]{12,}| ?\S.* [▔─]+)\s*$/;
  // The name of the session, left of the input box (claude-chat.js NAME_RE).
  const NAME = /^(?=.{12})(?:\s*─+)? \S.* ─+\s*$/;
  const text = (l) => (l || '').trim();
  const flat = (s) => String(s).replace(/\s+/g, ' ').trim();

  // lines: the screen, top to bottom.
  // -> null, or the list:
  //   { view: 'list', count: '3 shells', rows: [{ label, status, group }],
  //     sel: the highlighted one or -1, up, down: how many are out of sight }
  // or one of them:
  //   { view: 'one', title, kind, facts: [{ name, value }], parts: [{ name,
  //     lines, note }], stop: may it be stopped, back: to the list }
  function parseTasks(lines) {
    const all = (lines || []).map((l) => String(l).replace(/\s+$/, ''));
    while (all.length && (!text(all[all.length - 1]) || NAME.test(all[all.length - 1]))) all.pop();
    for (let y = all.length - 1; y >= 0; y--) {
      const p = EDGE.test(all[y]) && parseDialog(all.slice(y + 1));
      if (p) return p;
      if (/^\s*[▔─]{12,}\s*$/.test(all[y])) return null;
    }
    return null;
  }

  function parseDialog(body) {
    const at = body.findIndex((l) => text(l));
    if (at < 0) return null;
    // The keys, at the bottom: one to four rows.
    let end = body.length;
    while (end > at && text(body[end - 1])) end--;
    const keys = flat(body.slice(end).join(' '));
    const closes = /\besc to close$/i.test(keys);
    if (text(body[at]) === 'Background') return closes ? parseList(body.slice(at + 1, end)) : null;
    return parseOne(body.slice(at), closes && /^← to go back\b/i.test(keys) ? body.length - end : 0, keys);
  }

  function parseList(rows) {
    const out = { view: 'list', count: '', rows: [], sel: -1, up: 0, down: 0 };
    let group = '';
    for (const l of rows) {
      const t = text(l);
      if (!t) continue;
      const more = /^([↑↓]) (\d+) more$/.exec(t);
      if (more) { out[more[1] === '↑' ? 'up' : 'down'] = +more[2]; continue; }
      const m = /^\s*(❯)?\s*[●○◯◌✓✔✗✘×◐]\s+(\S.*)$/.exec(l);
      if (m) {
        const s = /^(.*\S)\s{2,}(\S.*)$/.exec(m[2]);
        if (m[1]) out.sel = out.rows.length;
        out.rows.push({ label: s ? s[1] : m[2], status: s ? s[2] : '', group });
      } else if (/^(?:❯\s*)?Earlier in this session\b/.test(t)) break;
      else if (!out.rows.length && !group && !out.count) out.count = t;
      else group = t;
    }
    // ("Earlier in this session" is counted as one of those out of sight.)
    const n = /^\d+/.exec(out.count);
    if (n && out.down) out.down = Math.max(0, +n[0] - out.up - out.rows.length);
    return out;
  }

  // keyRows: how many the keys take at the end; 0: they are out of sight.
  function parseOne(rows, keyRows, keys) {
    const body = rows.slice(0, rows.length - keyRows);
    let gap = body.findIndex((l) => !text(l));
    if (gap < 0) gap = body.length;
    const head = body.slice(0, gap).map(text);
    // "shell"; "general-purpose · 9s · 30 tokens · 1 / tool · Opus 5.6"
    const k = head.findIndex((t, i) => i && (/^[a-z][\w -]*$/i.test(t) && i === head.length - 1 && /^[a-z]/.test(t) ? /^(?:shell|monitor|agent|workflow|task|remote[\w -]*)$/i.test(t) : /^[\w-]+(?: [\w-]+)? · \d/.test(t)));
    if (k < 0) return null;
    if (!keyRows && !body.some((l) => /^\s*Status:\s/.test(l)) && !body.some((l) => /^\s*(?:Progress|Prompt|Output)$/.test(l))) return null;
    const out = { view: 'one', title: flat(head.slice(0, k).join(' ')), kind: flat(head.slice(k).join(' ')), facts: [], parts: [], stop: !keyRows || /\bx to stop\b/i.test(keys), back: true };
    let part = null, fact = null, col = 0;
    for (const l of body.slice(gap)) {
      const t = text(l).replace(/\s*[↑↓]$/, '');
      const f = !part && /^(\s*)([A-Z][\w ]{1,18}:)(\s+)(\S.*)$/.exec(l);
      if (f) { fact = { name: f[2].slice(0, -1), value: f[4].trim() }; col = f[1].length + f[2].length + f[3].length; out.facts.push(fact); continue; }
      if (!t) { fact = null; if (part && part.lines.length) part.lines.push(''); continue; }
      if (fact && l.search(/\S/) >= col) { fact.value += ` ${t}`; continue; }
      if (/^(?:Output|Progress|Prompt|Result|Error|Activity|Description)$/.test(t)) { part = { name: t, lines: [], note: '' }; out.parts.push(part); fact = null; continue; }
      if (/^[╭╰][─]+[╮╯]?$/.test(t)) continue;
      if (!part) continue;
      if (/^Showing \d+/.test(t)) { part.note = t; continue; }
      const boxed = /^│ ?(.*?)\s*│?$/.exec(t);
      part.lines.push(boxed ? boxed[1] : l.replace(/^ {1,2}/, '').replace(/\s*[↑↓]$/, ''));
    }
    for (const p of out.parts) while (p.lines.length && !p.lines[p.lines.length - 1]) p.lines.pop();
    return out;
  }

  // How many run in the background, by the rows under Claude's input box:
  // "auto mode on · 1 shell", "· 2 background tasks", and for agents alone a
  // row for each ("◯ general-purpose  … 4s").
  function countTasks(below) {
    for (const l of below || []) {
      const m = /· (\d+) (?:(?:shell|monitor|background [a-z]+|task)s?(?= ·|\s*…|\s*$)|(?:s|sh|she|shel|b[a-z ]*)…)/.exec(l);
      if (m) return +m[1];
    }
    const at = (below || []).findIndex((l) => /^\s*(?:❯\s*)?[●◯○] main\b/.test(l));
    return at < 0 ? 0 : below.slice(at + 1).filter((l) => /^\s*(?:❯\s*)?◯ \S/.test(l)).length;
  }

  // el: the card's part for it. opts:
  //   read()       the dialog on the screen now (parseTasks), or null
  //   type(keys)   keys into the terminal; false: not sent
  //   toast(text)
  function create(el, opts) {
    const $ = (c) => el.querySelector(`.${c}`);
    const title = $('tk-title'), back = $('tk-back'), body = $('tk-body'), foot = $('tk-end');
    let now = null;    // what is shown (parseTasks)
    let listed = false; // there is a list to go back to
    let busy = false;
    let sure = '', sureTimer = 0; // the Stop button that was tapped once
    let armed = '';    // the list as it was then
    let drawn = '', seen = '', seenAt = 0, again = 0;
    let closing = null;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const print = (p) => JSON.stringify(p);
    const rowsOf = (p) => (p && p.view === 'list' ? print([p.count, p.up, p.down, p.rows.map((r) => r.label)]) : '');
    const unsure = () => { sure = armed = ''; clearTimeout(sureTimer); };

    // The same element each time, and never out of the page for a redraw: the
    // one under a finger or the mouse, or with the focus, must stay.
    const parts = new Map();
    const make = (key, tag, cls, s) => {
      const e = parts.get(key) || document.createElement(tag);
      parts.set(key, e);
      if (e.className !== (cls || '')) e.className = cls || '';
      if (s !== undefined && e.textContent !== s) e.textContent = s;
      return e;
    };
    const put = (parent, all) => {
      all.forEach((e, i) => { if (parent.childNodes[i] !== e) parent.insertBefore(e, parent.childNodes[i] || null); });
      while (parent.childNodes.length > all.length) parent.lastChild.remove();
      return parent;
    };
    const button = (cls, act, key, s, label) => {
      const b = make(`${act} ${key}`, 'button', cls, s);
      b.type = 'button'; b.dataset.tk = act; b.dataset.key = key;
      if (label) b.setAttribute('aria-label', label);
      return b;
    };
    function stopButton(key, what) {
      const asked = sure === key;
      return button('tk-stop' + (asked ? ' tk-sure' : ''), 'stop', key, asked ? 'Stop it?' : 'Stop', `${asked ? 'Yes, stop' : 'Stop'} ${what}`);
    }
    const keyOf = (p, i) => `${p.up + i} ${p.rows[i].label}`;
    const oneKey = (p) => `one ${p.title}`;

    function draw() {
      const p = now;
      const sig = print([p, sure, busy]);
      if (sig === drawn) return;
      drawn = sig;
      back.hidden = p.view !== 'one' || !listed;
      el.classList.toggle('tk-busy', busy);
      const was = body.scrollTop, same = body.dataset.of === (p.view === 'one' ? p.title : '');
      body.dataset.of = p.view === 'one' ? p.title : '';
      const out = [];
      if (p.view === 'list') {
        title.textContent = 'Running in the background';
        const more = (n, way) => button('tk-more', way, '', `${n} more`, `Show ${n} more`);
        if (p.up) out.push(more(p.up, 'up'));
        let group = '';
        p.rows.forEach((r, i) => {
          if (r.group !== group) { group = r.group; out.push(make(`group ${group}`, 'div', 'tk-group', group)); }
          const k = keyOf(p, i);
          const open = put(button('tk-open', 'open', k), [make(`label ${k}`, 'span', 'tk-label', r.label), make(`status ${k}`, 'span', 'tk-sub', r.status)]);
          out.push(put(make(`row ${k}`, 'div', 'tk-row'), [open, ...(/^running\b/i.test(r.status) ? [stopButton(k, r.label)] : [])]));
        });
        if (p.down) out.push(more(p.down, 'down'));
        if (!p.rows.length) out.push(make('none', 'p', 'tk-none', 'Nothing is running.'));
      } else {
        title.textContent = p.title;
        out.push(put(make('facts', 'div', 'tk-facts'), [make('kind', 'div', 'tk-sub', p.kind),
          ...p.facts.map((f, i) => put(make(`fact ${i}`, 'div', 'tk-fact'), [make(`name ${i}`, 'span', 'tk-name', f.name), make(`value ${i}`, 'span', /^command$/i.test(f.name) ? 'tk-code' : '', f.value)]))]));
        p.parts.forEach((s, i) => out.push(make(`part ${i}`, 'div', 'tk-group', s.name + (s.note ? ` · ${s.note.toLowerCase()}` : '')), make(`text ${i}`, 'pre', 'tk-out', s.lines.join('\n') || '–')));
      }
      const held = document.activeElement, mine = el.contains(held);
      put(foot, p.view === 'one' && p.stop ? [stopButton(oneKey(p), p.title)] : []);
      put(body, out);
      body.scrollTop = same ? was : 0;
      // (Or what had the focus is gone, with the row it was on.)
      if (mine && document.activeElement !== held) (el.contains(held) ? held : $('tk-close')).focus({ preventScroll: true });
    }

    async function until(ok, ms = WAIT_MS, still = STILL_MS) {
      const end = Date.now() + ms;
      for (let was = '', since = 0; ;) {
        const p = opts.read();
        const is = p ? print(p.view === 'list' ? p : [p.title]) : '';
        if (is !== was) { was = is; since = Date.now(); }
        if (ok(p) && Date.now() - since >= still) return p || true;
        if (Date.now() > end || (el.hidden && p)) return null;
        await sleep(40);
      }
    }
    const alone = async (fn) => {
      if (busy || closing || !now) return;
      busy = true; draw();
      try { if (await fn() === false) opts.toast('That did not work. Look at the list again.'); } finally { busy = false; if (now) draw(); }
    };
    // Claude's highlight on that task: only where it is seen to be, by its
    // place and its name, a key follows.
    async function go(key) {
      let p = await until((q) => q && q.view === 'list');
      for (let i = 0; p && i < 80; i++) {
        const at = p.rows.findIndex((r, k) => keyOf(p, k) === key);
        if (at >= 0 && p.sel === at) return until((q) => q && q.view === 'list' && q.sel >= 0 && keyOf(q, q.sel) === key);
        const n = +key.slice(0, key.indexOf(' '));
        if (at < 0 && n >= p.up && n < p.up + p.rows.length) return null; // the list has changed
        // (One at a time: Claude takes a burst of arrows for a scroll wheel.)
        const was = print([p.up, p.sel]);
        if (opts.type(p.sel < 0 || n < p.up + p.sel ? UP : DOWN) === false) return null;
        p = await until((q) => q && q.view === 'list' && print([q.up, q.sel]) !== was, WAIT_MS, 0);
      }
      return null;
    }

    const acts = {
      async open(b) {
        unsure();
        if (!await go(b.dataset.key)) return false;
        if (opts.type('\r') === false) return false;
        return !!await until((p) => !p || p.view === 'one');
      },
      async stop(b) {
        const key = b.dataset.key;
        if (sure !== key) {
          unsure();
          sure = key;
          armed = rowsOf(now);
          sureTimer = setTimeout(() => { unsure(); if (now) draw(); }, 4000);
          return true;
        }
        const had = armed;
        unsure();
        // (Two of one name: only in the list that was there at the first tap is
        // it known which is which.)
        const p = had ? await go(key) : opts.read();
        if (!p || (had ? rowsOf(p) !== had : p.view !== 'one' || oneKey(p) !== key)) return false;
        const rows = p.view === 'list' ? print([p.up, p.down, p.rows]) : '';
        if (opts.type('x') === false) return false;
        return !!await until((q) => !q || (rows ? q.view === 'list' && print([q.up, q.down, q.rows]) !== rows : q.view === 'list'), 6000);
      },
      async back() {
        unsure();
        if (now.view !== 'one' || !opts.read()) return true;
        if (opts.type(LEFT) === false) return false;
        return !!await until((p) => !p || p.view === 'list');
      },
      async up() { return page(UP, 'up'); },
      async down() { return page(DOWN, 'down'); },
    };
    async function page(key, way) {
      let p = await until((q) => q && q.view === 'list');
      if (!p) return false;
      // Till the last row in view is the first one, or there is no more.
      const to = way === 'up' ? Math.max(0, p.up - p.rows.length + 1) : Math.min(p.up + 2 * p.rows.length, p.up + p.rows.length + p.down) - 1;
      for (let i = 0; p && i < 40 && (p.sel < 0 ? way === 'up' : way === 'up' ? p.up + p.sel > to : p.up + p.sel < to); i++) {
        const was = print([p.up, p.sel]);
        if (opts.type(key) === false) return false;
        p = await until((q) => q && q.view === 'list' && print([q.up, q.sel]) !== was, WAIT_MS, 0);
      }
      return !!p;
    }

    async function shut() {
      for (let i = 0; busy && i < 400; i++) await sleep(25); // (a Stop may close it)
      if (!opts.read()) return true;
      if (opts.type(ESC) === false) return false;
      if (await until((p) => !p, 8000)) return true;
      opts.toast('Claude did not close the list. Tap Close again.');
      return false;
    }

    return {
      open: () => !!now,
      show(p) {
        el.hidden = false;
        const is = print(p);
        // (A dialog half drawn is not taken over a whole one.)
        if (now && is !== print(now)) {
          if (is !== seen) { seen = is; seenAt = Date.now(); }
          if (Date.now() - seenAt < STILL_MS) {
            clearTimeout(again);
            again = setTimeout(() => { const q = now && opts.read(); if (q) this.show(q); }, STILL_MS);
            return;
          }
        }
        if (p.view === 'list') listed = true;
        if (armed && p.view === 'list' && rowsOf(p) !== armed) unsure();
        now = p;
        draw();
      },
      hide() { if (el.hidden && !now) return; now = null; listed = false; unsure(); drawn = seen = ''; clearTimeout(again); el.hidden = true; parts.clear(); body.replaceChildren(); foot.replaceChildren(); },
      // Closes Claude's dialog. One Esc, and only while the dialog is there:
      // with nothing open it stops Claude's work, and on a slow link what is
      // shown here is old. -> is it closed?
      close() {
        if (!closing) closing = shut().finally(() => { closing = null; });
        return closing;
      },
      tap(b) {
        const act = b.dataset.tk;
        if (act === 'close') return this.close();
        return acts[act] ? alone(() => acts[act](b)) : null;
      },
    };
  }

  return { parseTasks, countTasks, create };
}));
