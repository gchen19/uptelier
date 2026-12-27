// The list of earlier conversations an agent opens with (claude --resume,
// codex resume, /resume), drawn as rows to tap in place of its screen. The
// agent's own list stays in charge: what is shown is read off its screen
// (agent-start.js), and a tap moves its highlight there and presses Enter.
(function () {
  'use strict';

  const DOWN = '\x1b[B', UP = '\x1b[A';
  const WAIT_MS = 2500;
  const STILL_MS = 120; // a repaint comes in pieces: only a list that has held this long is read

  // el: the card's part for it. opts:
  //   read()         the list on the screen now (parseSessions), or null
  //   type(keys)     keys into the terminal; false: not sent
  //   edit(a, b)     the keys that make the text a into b
  //   toast(text)
  //   picked()       a conversation was chosen and is opening
  //   everywhere()   the list of all folders, or null for an agent without one
  function create(el, opts) {
    const $ = (cls) => el.querySelector(`.${cls}`);
    const list = $('ss-list'), find = $('ss-find'), up = $('ss-up'), down = $('ss-down'), all = $('ss-all'), title = $('ss-title');
    let s = null; // { rows, base, total, query, sent, typedAt, drawn, p }
    let busy = false;
    let seen = '', seenAt = 0, again = 0; // a list just read, not taken yet (show)
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const same = (a, b) => !!a && !!b && a.label === b.label;
    const print = (p) => JSON.stringify([p.first, p.sel, p.query, p.rows.map((r) => [r.label, r.sub])]);

    // Add what is on the screen to what was seen before. Without a count of
    // the ones above it (Qwen Code, Copilot) there is no telling where it
    // belongs: only the screen's rows are shown then.
    function take(p) {
      const n = p.rows.length;
      const total = p.first === null ? null : p.first + n + p.down;
      const fits = s && p.first !== null && s.total === total && s.query === p.query
        && p.first <= s.base + s.rows.length && p.first + n >= s.base
        && p.rows.every((r, i) => { const o = s.rows[p.first + i - s.base]; return !o || same(o, r); });
      if (!s) s = { sent: p.query, typedAt: 0, drawn: '' };
      if (!fits) { s.rows = []; s.base = p.first || 0; }
      const before = Math.max(0, s.base - (p.first || 0));
      if (before) { s.rows = p.rows.slice(0, before).concat(s.rows); s.base = p.first; }
      p.rows.forEach((r, i) => { s.rows[(p.first || 0) + i - s.base] = r; });
      Object.assign(s, { total, query: p.query, p });
    }

    const at = (p) => (p.first || 0) + p.sel;

    function draw() {
      const p = s.p;
      const above = p.first === null ? p.up : s.base;
      const below = p.first === null ? p.down : s.total - s.base - s.rows.length;
      const sig = JSON.stringify([s.base, s.rows.map((r) => [r.label, r.sub])]);
      if (sig !== s.drawn) {
        s.drawn = sig;
        list.replaceChildren(...s.rows.map((r, i) => {
          const b = document.createElement('button');
          b.type = 'button'; b.className = 'ss-row'; b.dataset.i = String(s.base + i);
          const t = document.createElement('span'); t.className = 'ss-label'; t.textContent = r.label;
          b.append(t);
          if (r.sub) { const d = document.createElement('span'); d.className = 'ss-sub'; d.textContent = r.sub; b.append(d); }
          return b;
        }));
      }
      for (const b of list.children) b.classList.toggle('ss-sel', +b.dataset.i === at(p) && p.sel >= 0);
      const label = (n, some, one) => (typeof n === 'number' ? `${some} (${n})` : one);
      up.hidden = !above; up.textContent = label(above, 'Show newer', 'Newer');
      down.hidden = !below; down.textContent = label(below, 'Show more', 'Older');
      $('ss-none').hidden = !!s.rows.length;
      find.hidden = !p.search;
      if (document.activeElement !== find && Date.now() - s.typedAt > WAIT_MS && find.value !== p.query) { find.value = p.query; s.sent = p.query; }
      title.textContent = p.title === 'Fork' ? 'Copy an earlier conversation' : 'Continue a conversation';
      all.hidden = !opts.everywhere();
    }

    async function until(ok) {
      const end = Date.now() + WAIT_MS;
      for (let was = '', since = 0; ;) {
        const p = opts.read();
        const now = p ? print(p) : '';
        if (now !== was) { was = now; since = Date.now(); }
        if (p && ok(p) && Date.now() - since >= STILL_MS) return p;
        if (Date.now() > end || !s) return null;
        await sleep(40);
      }
    }
    // With the highlight in the list: on the search line, arrows and Enter
    // mean something else.
    async function ready() {
      const p = opts.read();
      if (!p || !p.ready) return p;
      return opts.type(p.ready) === false ? null : until((q) => !q.ready && q.sel >= 0);
    }
    const alone = (fn) => async (...a) => { if (busy || !s) return; busy = true; try { await fn(...a); } finally { busy = false; } };

    // Move first, and press Enter only once the agent shows the highlight on
    // that row: with both in one go Qwen Code opens the row it was on before.
    const pick = alone(async (b) => {
      const i = +b.dataset.i;
      const want = s.rows[i - s.base];
      b.classList.add('ss-opening');
      b.setAttribute('aria-busy', 'true');
      let p = await ready();
      if (p && p.sel >= 0) {
        const by = i - at(p);
        const was = print(p);
        const there = (q) => q.sel >= 0 && same(q.rows[q.sel], want)
          && (q.first === null ? q.rows[q.sel].sub === want.sub && (!by || print(q) !== was) : at(q) === i);
        if (by && opts.type((by > 0 ? DOWN : UP).repeat(Math.abs(by))) === false) p = null;
        else p = await until(there);
      } else p = null;
      if (p && opts.type('\r') !== false) {
        opts.picked();
        const end = Date.now() + 6000;
        while (s && Date.now() < end) await sleep(100);
      } else if (s) opts.toast('The list has changed. Pick again.');
      b.classList.remove('ss-opening');
      b.removeAttribute('aria-busy');
    });

    // The agent only draws what fits its screen: move on to see more, never so
    // far that a row is passed unseen. Where it then keeps the highlight (first,
    // last, in the middle) says how far the next step may go.
    const page = alone(async (dir) => {
      const had = s.rows.length;
      let slack = 0;
      for (let k = 0; k < 8 && s && s.rows.length < had + 10; k++) {
        const p = await ready();
        if (!p || p.sel < 0 || !(dir > 0 ? p.down : p.up)) break;
        const edge = dir > 0 ? p.rows.length - 1 - p.sel : p.sel;
        const left = dir > 0 ? p.down : p.up;
        if (opts.type((dir > 0 ? DOWN : UP).repeat(edge + (left === true ? 1 + slack : Math.min(1 + slack, left)))) === false) break;
        const was = print(p);
        const q = await until((x) => print(x) !== was);
        if (!q || !s) break;
        slack = dir > 0 ? q.sel : q.rows.length - 1 - q.sel;
        take(q); draw();
        if (q.first === null) { list.parentNode.scrollTop = 0; break; }
      }
    });

    let findTimer = 0;
    find.addEventListener('input', () => {
      clearTimeout(findTimer);
      findTimer = setTimeout(() => {
        if (!s) return;
        // Typed as keys: what came from a clipboard must not press any.
        const q = find.value.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/^\s+/, '');
        const from = Date.now() - s.typedAt > WAIT_MS ? s.query : s.sent;
        const d = q === from ? '' : opts.edit(from, q);
        if (d && opts.type(d) !== false) { s.sent = q; s.typedAt = Date.now(); }
      }, 180);
    });
    find.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); find.blur(); } });

    return {
      show(p) {
        el.hidden = false;
        if (!s) { take(p); draw(); return; }
        const now = print(p);
        if (now === print(s.p)) { seen = ''; draw(); return; }
        if (now !== seen) { seen = now; seenAt = Date.now(); }
        if (Date.now() - seenAt >= STILL_MS) { take(p); draw(); return; }
        clearTimeout(again);
        again = setTimeout(() => { const q = s && opts.read(); if (q) this.show(q); }, STILL_MS);
      },
      hide() { if (el.hidden && !s) return; s = null; seen = ''; clearTimeout(again); clearTimeout(findTimer); find.value = ''; el.hidden = true; list.replaceChildren(); },
      tap(b) {
        if (b.classList.contains('ss-row')) pick(b);
        else if (b === up) page(-1);
        else if (b === down) page(1);
        else if (b === all) opts.everywhere()();
      },
    };
  }

  window.HearthSessions = { create };
})();
