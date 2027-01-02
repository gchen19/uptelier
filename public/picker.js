// What an agent opens for you to pick from or to read (/effort, /model, /config,
// /agents, /themes), drawn as one card that looks the same for every agent: things to tap instead
// of arrow keys. The agent's own dialog stays in charge: what the card shows is
// read off its screen, each tap is sent as the keys it takes there, and the
// screen is looked at again before anything is confirmed.
//
// A picker:
//   title, note
//   options   [{ label, desc, head, selected, current }]  the rows in view.
//             selected: highlighted now; current: in use; head: the group it is
//             under (null: not known, the heading is out of view)
//   pick      true: a tap takes the option. Else it only moves the highlight
//             and one of the actions takes it (there is more to choose)
//   more      the list may go on outside the view
//   level     { name, value, values } | null   a scale, moved with left / right
//   toggles   [{ label, desc, on, key, later }]   later: the dialog has no such
//             switch. It is kept in the card and set after it was confirmed
//   about     words about what is highlighted
//   search    { text } | null   the dialog has a field to filter the list
//   actions   [{ label, key, main, cancel }]
// and, of Claude's other dialogs:
//   tabs      [{ label, on }]       pages of it, moved with left / right
//   step      { name, value } | null   a value to move with left / right
//   field     { name, text, hint } | null   a line to type
//   text      what it says, row by row, when there is nothing to pick
//   tapKey    the key that takes an option (Enter)
//   unsure    it fills the screen: there may be more of the list, unsaid
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.UptelPicker = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  const isNode = typeof module === 'object' && module.exports;
  const claudeApi = () => (root && root.UptelClaude) || (isNode ? require('./claude-chat.js') : null);
  const UP = '\x1b[A', DOWN = '\x1b[B', RIGHT = '\x1b[C', LEFT = '\x1b[D';
  const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  // ---- Claude Code (2.1.358) ------------------------------------------------
  //   Effort                                  Select model
  //          ‹ high ›                         ❯ 1. Default ✔   Use the default …
  //      Ultracode  off                         2. Opus        Opus 5.6
  //      tab to toggle                        ◐ Medium effort (default) ←/→ to adjust
  //   ←/→ to adjust · s to use this session only · enter to save · esc to cancel
  // With room (56 columns) the first is a scale, "──▲──" over all of its names.
  const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
  const ADJUST = /([A-Za-z]+) effort(?: \(default\))?\s+←\/→ to adjust\s*/;
  // What follows that in /model while it is on, wrapped anywhere.
  const ULTRA = /^·\s*Ultracode\s+on\b(?:\s*\(\/effort\))?\s*/;

  function claudeScale(rows) {
    for (let y = 0; y < rows.length; y++) {
      const m = /^\s*(‹)?\s*([A-Za-z]+)\s*(›)?\s*$/.exec(rows[y]);
      if (m && (m[1] || m[3])) {
        const value = m[2].toLowerCase(), i = LEVELS.indexOf(value);
        if (i < 0) return { value, values: [value], from: y, end: y };
        // (No arrow on a side: nothing further that way.)
        return { value, values: LEVELS.slice(m[1] ? 0 : i, m[3] ? LEVELS.length : i + 1), from: y, end: y };
      }
      const s = /─*▲─*/.exec(rows[y]);
      if (s && s[0].length > 8 && rows[y + 1]) {
        const mark = rows[y].indexOf('▲'), to = s.index + s[0].length;
        const names = [...rows[y + 1].slice(0, to + 2).matchAll(/\S+/g)].map((x) => ({ name: x[0].toLowerCase(), at: x.index + x[0].length / 2 }));
        if (names.length < 2) return null;
        const near = names.reduce((a, b) => (Math.abs(b.at - mark) < Math.abs(a.at - mark) ? b : a));
        return { value: near.name, values: names.map((n) => n.name), from: y, end: y + 1 };
      }
    }
    return null;
  }

  // The numbered rows, in two columns that both wrap.
  function claudeRows(rows) {
    const OPT = /^\s*(❯)?\s*(\d{1,2})\.\s+(\S.*)$/;
    const from = rows.findIndex((r) => OPT.test(r));
    if (from < 0) return null;
    let to = from;
    while (to < rows.length && rows[to].trim() && !/^\s*[↑↓] \d+ more\s*$/.test(rows[to])) to++;
    const plain = rows.slice(from, to).map((r) => r.replace(/[✔✓]/g, ' '));
    const second = plain.map((r) => (OPT.test(r) ? /^(\s*❯?\s*\d+\.\s+\S.*?\s{2,})\S/.exec(r) : null)).filter(Boolean).map((m) => m[1].length);
    const col = second.length ? Math.max(...second) : Infinity;
    const options = [];
    plain.forEach((r, k) => {
      const m = OPT.exec(r);
      const left = r.slice(0, col).replace(/^\s*❯?\s*\d{1,2}\.\s+/, '').trim(), right = col === Infinity ? '' : r.slice(col).trim();
      if (m) options.push({ n: +m[2], label: left, desc: right, head: '', selected: !!m[1], current: /[✔✓]/.test(rows[from + k]) });
      else {
        const o = options[options.length - 1];
        o.label = `${o.label} ${left}`.trim(); o.desc = `${o.desc} ${right}`.trim();
      }
    });
    if (options.some((o, k) => o.n !== options[0].n + k)) return null;
    const hint = (y, sign) => new RegExp(`^\\s*${sign} \\d+ more\\s*$`).test(rows[y] || '');
    return { options, from, to, above: options[0].n > 1, below: hint(to, '↓') };
  }

  // style(y): the cells of row y of the screen (agents.js rowCells). Without it
  // only the two above are read.
  function claude(lines, style) {
    const C = claudeApi();
    let d = C && C.parseDialog(lines);
    if (d) {
      // On a low screen (the keyboard is up) its end is cut off, and with it the
      // row that names the keys. They are the same ones as ever.
      const full = d.from <= 5 && lines.slice(-4).some((l) => l.trim()) && !d.keys.some((k) => k.key === '\x1b');
      if (full) d = { ...d, cut: true, keys: [...d.keys.filter((k) => k.key !== '\r'), { key: '\r', name: 'Enter', does: 'save' }, { key: '\x1b', name: 'Esc', does: 'cancel' }] };
      const p = claudeSetting(lines, d);
      if (p || !style) return p;
      return claudeAny(lines, full ? { ...d, keys: d.keys.filter((k) => k.key !== '\r') } : d, style, C);
    }
    // The classic renderer lets a dialog taller than the screen run out at the
    // top: its edge first, then its title. Of a list what is left will do.
    if (!style || !C || !C.hidesWork(lines) || C.parseDialog(['▔'.repeat(12), ...lines]) === null) return null;
    const y = lines.findIndex((l) => l.trim());
    if (y < 0 || !/\besc to [a-z]/.test(lines.map((l) => l.trim()).filter(Boolean).slice(-6).join(' '))) return null;
    const e = C.parseDialog(['▔'.repeat(12), ...lines.slice(y)]);
    const cut = { from: e.from + y - 1, to: e.to + y - 1, keys: e.keys };
    const p = claudeSetting(lines, cut) || claudeAny(lines, cut, style, C);
    if (p || y > 1) return p;
    const rest = claudeAny(lines, cut, style, C, true);
    return rest && rest.options.length ? { ...rest, partial: true } : null;
  }
  function claudeSetting(lines, d) {
    const rows = lines.slice(d.from, d.to);
    const start = rows.findIndex((r) => r.trim());
    const list = claudeRows(rows);
    const scale = list || rows.some((r) => /^\s*❯ /.test(r)) ? null : claudeScale(rows);
    const text = (from, to) => rows.slice(from, to).map((r) => r.trim()).join('\n').split(/\n{2,}/).map((p) => p.replace(/\n/g, ' ').trim()).filter(Boolean);
    let level = null;
    const about = [];
    const toggles = [];
    if (list) {
      if (!list.options.some((o) => o.selected)) return null;
      for (const p0 of text(list.to, rows.length)) {
        const p = p0.replace(/\s*↓$/, ''); // (a low screen: there is more of it)
        const m = ADJUST.exec(p);
        if (m) level = { name: 'Effort', value: m[1].toLowerCase(), values: LEVELS.includes(m[1].toLowerCase()) ? LEVELS : [m[1].toLowerCase()] };
        let rest = m ? p.slice(m.index + m[0].length).trim() : p.replace(/^[↑↓] \d+ more\s*/, '');
        // Claude only says here that it is on, and where to change it. Cut off
        // after its dot, or where that had no room left, there is no telling.
        if (m && /^select model$/i.test(rows[start].trim())) {
          const on = ULTRA.test(rest);
          if (on) rest = rest.replace(ULTRA, '');
          const last = lines.slice(d.from).filter((r) => r.trim()).pop().replace(/\s*↓?\s*$/, ''), wide = (lines[d.from - 1] || '').trim().length;
          const cut = /^·(?:\s*Ultracode)?$/.test(rest) || (!rest && /adjust$/.test(last) && last.length + 4 > wide);
          if (on || !cut) toggles.push({ label: 'Ultracode', desc: 'Dynamic workflows on every task. Always for this session only', on, key: '', later: true });
          else rest = '';
        }
        if (rest) about.push(rest);
      }
      // A plain list answers to its numbers: a question card does that.
      if (!level && !(d.cut && /^select model$/i.test(rows[start].trim()))) return null;
    } else {
      if (!scale) return null;
      level = { name: rows[start].trim(), value: scale.value, values: scale.values };
      for (const r of rows) {
        const m = /(\S+)\s{2,}(on|off)\s*$/.exec(r);
        if (m && rows.some((x) => /\btab to toggle\b/.test(x))) toggles.push({ label: m[1], desc: '', on: m[2] === 'on', key: '\t' });
      }
      const words = rows.slice(scale.end + 1).filter((r) => !/\btab to toggle\s*$|\S\s{2,}(?:on|off)\s*$/.test(r));
      for (const t of toggles) {
        const k = words.findIndex((r) => r.trim().startsWith(`${t.label}: `));
        if (k >= 0) { const w = words.splice(k, 1)[0].trim(); if (!w.endsWith('…')) t.desc = capital(w.slice(t.label.length + 2)); }
      }
      about.push(...words.map((r) => r.trim()).join('\n').split(/\n{2,}/).map((p) => p.replace(/\n/g, ' ').trim()).filter(Boolean));
    }
    const SAYS = { save: 'Save as default', 'use this session only': 'This session only' };
    const actions = d.keys.filter((k) => k.key !== '\t').map((k) => ({
      label: SAYS[k.does] || capital(k.does), key: k.key, main: k.key === '\r', cancel: k.key === '\x1b',
    })).sort((a, b) => (b.main - a.main) || (a.cancel - b.cancel));
    if (!actions.some((a) => a.main)) return null;
    // (Over a scale: what it is about, not its ends and the value once more.)
    const over = list ? [] : rows.map((r) => (/^\s*(?:Faster\b.*\bSmarter|\S[^:]{0,30}:\s+\S.*)$/.test(r) && !/^\s*Current\b/.test(r) ? '' : r));
    const said = list ? text(start + 1, list.from).join(' ').replace(/\s*↑ \d+ more$/, '')
      : over.slice(start + 1, scale.from).map((r) => r.trim()).join('\n').split(/\n{2,}/).map((p) => p.replace(/\n/g, ' ').trim()).filter(Boolean).join('\n');
    return {
      title: rows[start].trim(), note: said,
      options: list ? list.options.map(({ n, ...o }) => o) : [], pick: false, more: !!list && (list.above || list.below), up: !!list && list.above,
      level, toggles, about: about.join(' '), search: null, actions,
    };
  }

  // Its other dialogs are all laid out alike:
  //   Settings  Status   Config   Usage     the title in bold, and its pages: the
  //                                         one shown has a background
  //   ⌕ Search settings…                    the field, "⌕" in colour with the cursor in it
  //   ❯ Auto-compact                        a list, "❯" in colour with the cursor in it,
  //       on                                grey what there is to say about a row
  //     ✔ Dark mode   [ ] a plugin
  //     ↓ 32 more
  //   enter to select · esc to close
  const MARK = /^(?:[✔✓◯●○☐☑☒◉→]|\[[ x✔✓]\]) /;
  const MORE = /^\s*([↑↓]) \d+ more\b/;
  const RULED = /^\s*[╌─━]{12,}\s*$/;
  function claudeAny(lines, d, style, C, headless) {
    if (C.wantsText && C.wantsText(lines)) return null; // (a code to paste: the message box takes it)
    let to0 = d.to;
    // (Its last paragraph, when it is all keys, some of which only it has.)
    while (to0 > d.from && !lines[to0 - 1].trim()) to0--;
    let f = to0;
    while (f > d.from && lines[f - 1].trim()) f--;
    const foot = lines.slice(f, to0).map((l) => l.trim()).join(' ').split(' · ');
    const extra = [];
    if (f > d.from + 1 && foot.every((k) => /^(?:enter|esc|tab|space|(?:(?:shift|ctrl|alt)\+)?[a-z]|shift\+tab|[←→↑↓/]+) to (?:[a-z]|$)/i.test(k))) {
      to0 = f;
      for (const k of foot) { const m = /^ctrl\+([a-z]) to (.{3,40})$/.exec(k); if (m) extra.push({ label: capital(m[2]), key: String.fromCharCode(m[1].charCodeAt(0) - 96), main: false, cancel: false }); }
    }
    const rows = lines.slice(d.from, to0);
    const cells = rows.map((r, k) => { const out = []; for (const c of style(d.from + k)) out[c.x] = c; return out; });
    const ink = (c) => !!c && c.ch.trim() !== '';
    const str = (r, a, b = r.length) => { let s = ''; for (let x = a; x < b; x++) s += r[x] ? r[x].ch : ''; return s.replace(/\s+$/, ''); };
    const start = rows.findIndex((r) => r.trim());
    const top = cells[start];
    let x0 = top.findIndex(ink);
    if (!headless && (x0 < 0 || x0 > 4)) return null;
    if (!headless && /[↯✻]/.test(top[x0].ch)) x0 = top.findIndex((c, x) => x > x0 && ink(c));
    if (!headless && !top[x0].bold) return null;
    let x1 = x0;
    // (The spaces in it may be plain: it skips over what was blank before.)
    const inTitle = (c) => ink(c) && c.bold && c.bg === 'd' && !c.inverse;
    while (x1 < top.length && (!top[x1] || inTitle(top[x1]) || (!ink(top[x1]) && inTitle(top[x1 + 1])))) x1++;
    let title = headless ? '' : str(top, x0, x1).trim();
    const cols = Math.max(0, ...cells.map((r) => r.length));
    let y = start + 1, h = start + 1; // h: under the title, which may take two rows
    while (y < rows.length && rows[y].trim()) y++;
    const alone = !str(top, x1).trim();
    while (!headless && alone && h < y && cells[h].findIndex(ink) === x0 && cells[h].every((c) => !ink(c) || inTitle(c))
      && rows[h - 1].trimEnd().length + 1 + /\S+/.exec(rows[h])[0].length > cols - 2) title += ` ${rows[h++].trim()}`;
    // Its pages, on as many rows as they take.
    const tabs = [];
    const lit = (c) => !!c && (c.bg !== 'd' || c.inverse);
    let head = headless ? start : h;
    // (Very narrow: all of them under the title.)
    const under = alone && h === start + 1 && cells.slice(h, y).some((r) => r.some((c) => ink(c) && lit(c)));
    if (!headless && (!alone || under)) {
      for (let k = under ? h : start; k < y; k++) {
        const r = cells[k];
        for (let x = k === start ? x1 : 0; x < r.length; x++) {
          if (!ink(r[x])) continue;
          let e = x;
          while (e < r.length && !(!ink(r[e]) && !ink(r[e + 1]))) e++;
          tabs.push({ label: str(r, x, e).trim(), on: lit(r[x]) });
          x = e;
        }
      }
      if (tabs.filter((t) => t.on).length !== 1) return null;
      head = y;
    }
    // A numbered list: a question card answers it with one key.
    if (rows.some((r) => /^\s*❯\s*\d+\. /.test(r))) return null;

    let search = null, field = null, step = null, up = false, below = false;
    const parts = [], options = [];
    // What was typed: grey is the hint, but for the cursor on its first letter.
    const typed = (r, a) => {
      let s = '';
      for (let x = a; x < r.length; x++) {
        const c = r[x];
        if (!c || (c.inverse && (!ink(c) || (r[x + 1] && r[x + 1].ghost && ink(r[x + 1]))))) continue;
        if (c.ghost && ink(c)) continue;
        s += c.ch;
      }
      return s.trim();
    };
    const isRow = (k) => /^ {1,4}❯ /.test(rows[k]);
    const paras = [];
    for (let k = head; k < rows.length; k++) {
      if (!rows[k].trim()) continue;
      if (k > head && rows[k - 1].trim() && paras.length) paras[paras.length - 1].push(k); else paras.push([k]);
    }
    let ruled = false, listed = false;
    for (const p of paras) {
      let keep = [];
      for (const k of p) {
        const r = cells[k], at = r.findIndex(ink), m = MORE.exec(rows[k]);
        if (RULED.test(rows[k])) { ruled = !ruled; if (listed) continue; }
        if (ruled && listed) continue; // (a preview)
        if (m) { if (m[1] === '↑') up = true; else below = true; continue; }
        if (r[at].ch === '⌕') { search = { text: typed(r, at + 1), on: !r[at].ghost, key: /(?:^|\s)\/ to search\b/.test(lines.slice(d.from).map((l) => l.trim()).join(' ')) ? '/' : '' }; continue; }
        if (r[at].ch === '>' && at <= 4 && !ink(r[at + 1])) {
          const over = keep.length ? rows[keep.pop()].trim() : '';
          field = { name: over.replace(/:$/, ''), text: typed(r, at + 1), hint: str(r, at + 1).trim() };
          continue;
        }
        const s = /^\s*(\S[^:]{0,40}):\s+(‹ )?(\S.*?)( ›)?\s*$/.exec(rows[k].replace(/\s{2,}[↑↓]\s*$/, ''));
        if (s && (s[2] || s[4])) { step = { name: s[1], value: s[3] }; continue; }
        keep.push(k);
      }
      if (!keep.length) continue;
      const list = keep.some(isRow);
      parts.push({ list, rows: keep });
      listed = listed || list;
    }
    // Its list may be in groups (/plugin), or a row at a time (/rewind), with
    // blank rows between: whatever begins where its names do.
    const main = parts.findIndex((p) => p.list);
    if (main >= 0) {
      const at = parts[main].rows.find(isRow), base = rows[at].indexOf('❯') + 2;
      for (const p of parts) p.list = p.list || (base >= 4 && cells[p.rows[0]].findIndex(ink) === base) || p.rows.some((k) => ink(cells[k][base]) && MARK.test(`${str(cells[k], base, base + 4)} `));
      const all = parts.filter((p) => p.list), ks = all.flatMap((p) => p.rows);
      if (!claudeList(ks.map((k) => cells[k]), ks.map((k) => rows[k]), options, cols, new Set(all.map((p) => ks.indexOf(p.rows[0]))))) return null;
    }
    const texts = parts.map((p, i) => ({ after: main >= 0 && i > main, rows: p.rows, list: p.list })).filter((p) => !p.list);
    // (An address goes on in the next row without a space. A path may, or it ended
    // there: it is left as it stands.)
    const joint = (a, b) => (/https?:\/\/\S*$/.test(a) && /^\S+$/.test(b) ? '' : /(?:^|\s)[~.]?\/\S*$/.test(a) ? '\n' : ' ');
    const flat = (list) => list.map((t) => t.rows.map((k) => rows[k].trim()).reduce((a, b) => a + joint(a, b) + b)).join('\n');
    const twice = () => options.some((o, k) => options.findIndex((x) => x.label === o.label && x.id === o.id) !== k);
    if (twice()) for (const o of options) o.id = o.desc;
    if (twice()) {
      if (up || below) return null; // (which one is it?)
      options.forEach((o, k) => { o.id = `${o.desc}#${options.slice(0, k).filter((x) => x.label === o.label && x.desc === o.desc).length}`; });
    }
    if (options.filter((o) => o.selected).length > 1) return null;

    const does = (key) => (d.keys.find((k) => k.key === key) || {}).does || '';
    const ticks = options.some((o) => o.tick !== undefined);
    const enter = does('\r');
    // A tap takes the option where that opens or chooses it; else it is only
    // the one that a button is for.
    const tapKey = does(' ') && (ticks || !enter) ? ' ' : '\r';
    // ("✔ Diff" that space turns off is on, not the one in use.)
    if (tapKey === ' ' && !ticks) for (const o of options) { o.tick = o.wait ? !/\boff\b/.test(o.desc) : o.current; o.current = false; }
    for (const o of options) delete o.wait;
    const reads = !enter && tapKey !== ' ' && options.some((o) => o.item); // (entries to read: nothing opens)
    for (const o of options) delete o.item;
    const pick = tapKey === ' ' || (!enter && !reads) || /^(?:select|view|open|choose|change|edit|toggle|continue)\b/.test(enter);
    const actions = d.keys.filter((k) => k.key !== '\x1b' && !(options.length && pick && k.key === tapKey) && !/^(?:search|navigate|switch|adjust|cycle)\b/.test(k.does))
      .map((k) => ({ label: capital(k.does), key: k.key, main: k.key === '\r', cancel: false }));
    if (d.cut && (step || field)) actions.push({ label: 'Apply', key: '\r', main: true, cancel: false });
    const esc = search && search.on ? '' : does('\x1b'); // (there it says what it does to the field)
    actions.push({ label: esc ? capital(esc) : 'Close', key: '\x1b', main: false, cancel: true });
    actions.push(...extra);
    actions.sort((a, b) => (b.main - a.main) || (a.cancel - b.cancel));
    // Only words: as they stand, tables and pictures with them.
    const bare = !options.length;
    // (Very low, Claude shows a few rows of a list and doesn't say so.)
    const unsure = !bare && d.from <= 5 && lines.length <= 24 && !up && !below && options.length <= 5 && !(search && search.text);
    const from = bare && texts.length ? Math.min(...texts.map((t) => t.rows[0])) : 0;
    const to = bare && texts.length ? Math.max(...texts.map((t) => t.rows[t.rows.length - 1])) + 1 : 0;
    const taken = new Set(bare ? texts.flatMap((t) => t.rows) : []);
    const text = bare && !field && !step ? rows.slice(from, to).map((r, k) => (!r.trim() || taken.has(from + k) ? r.replace(/^ {1,2}/, '').replace(/\s+[↑↓]?\s*$/, '') : null)).filter((r) => r !== null) : [];
    const on = rows.slice(from, to);
    const scrolls = bare && !options.length && on.some((r) => /\s{2}[↑↓]\s*$/.test(r));
    return {
      title, note: bare && !field && !step ? '' : flat(texts.filter((t) => !t.after)), options, pick, tapKey, more: up || below || unsure, up, below, ...(unsure ? { unsure } : {}),
      level: null, toggles: [], about: flat(texts.filter((t) => t.after)), search, actions, tabs, step, field, text, scrolls, any: true,
    };
  }

  // Rows of a list into options. first: those that begin a paragraph.
  // -> false: not one that can be read
  function claudeList(cells, rows, options, cols, first) {
    const ink = (c) => !!c && c.ch.trim() !== '';
    const str = (r, a, b = r.length) => { let s = ''; for (let x = a; x < b; x++) s += r[x] ? r[x].ch : ''; return s.trim(); };
    const at = rows.findIndex((r) => /^\s*❯ /.test(r));
    const base = rows[at].indexOf('❯') + 2;
    const mark = (r) => { const m = MARK.exec(str(r, base, base + 4) + ' '); return m && ink(r[base]) ? m[0].trim() : ''; };
    const marks = cells.map(mark);
    const wide = Math.max(0, ...marks.map((m) => m.length));
    const col = wide ? base + wide + 1 : base;
    // "● Added …" is an entry of a text: what stands under it goes on with it.
    const item = marks.includes('●') && marks.every((m) => !m || m === '●');
    const width = Math.max(...rows.map((r) => r.trimEnd().length));
    const begin = (r) => { for (let x = base; x < r.length; x++) if (ink(r[x])) return x; return -1; };
    const deep = cells.some((r) => { const x = begin(r); return x > col && r[x].ghost; }); // (values under their names)
    const ends = (r, x) => { while (x < r.length && !(!ink(r[x]) && !ink(r[x + 1]))) x++; return x; };
    const next = (r, x) => { while (x < r.length && !ink(r[x])) x++; return x < r.length ? x : -1; };
    // A word cut at the edge goes on in the next row; else a space was there.
    const add = (a, b, full) => (!a ? b : full && /^[a-z]/.test(b) ? a + b : `${a} ${b}`);
    const cut = (r, x) => rows[r].trimEnd().length >= cols - 2 && /^\S+$/.test(str(cells[r], x));
    const got = [];
    let group = '';
    cells.forEach((r, k) => {
      const sel = /^\s*❯ /.test(rows[k]), x = sel ? begin(r) : r.findIndex(ink), m = marks[k], o = got[got.length - 1];
      if (x < 0) return;
      if (x < base || (wide && !item && !sel && !m && x === base && first.has(k) && r[x].bold)) { group = rows[k].trim(); return; } // a heading
      const word = /^\S+/.exec(str(r, x))[0], end = rows[k].trimEnd().length;
      const goes = !!o && !sel && !m && !first.has(k) && (item
        || (x === o.x && !r[x].ghost && o.fg !== 'd' && r[x].fg === o.fg) // (the highlighted one is in its colour, all of it)
        || (!o.desc && deep && o.end + 1 + word.length > width)
        || (!o.desc && x === o.x && /^[a-z]/.test(word) && / /.test(o.label) && o.end + 1 + word.length > cols - 2));
      // (Grey where the names stand, under a value: a row that is off now. Or
      // beside one, where the others have theirs.)
      const second = next(r, ends(r, x));
      if (!goes && (sel || m || (x === col && (!r[x].ghost || (!!o && !!o.desc && (deep || (o.vx > 0 && second === o.vx))))))) {
        const l = m ? col : x, e = ends(r, l), v = next(r, e), at0 = rows[k].indexOf('❯');
        const n = { label: str(r, l, e), desc: str(r, e), head: group, selected: sel && !r[at0].ghost, current: /[✔✓]/.test(m) && m.length === 1, end, x: l, fg: sel && r[l] ? r[l].fg : 'd', vx: v, dk: k, id: '' };
        if (m.length === 3 || /[☐☑☒]/.test(m)) n.tick = !/[ ☐]/.test(m.length === 3 ? m[1] : m);
        if (m === '→') n.wait = true;
        if (item) n.item = true;
        got.push(n);
      } else if (o) {
        if (item) { const was = cells[k - 1], last = was[o.end - 1]; o.label = add(o.label, str(r, x), o.end === width && !!last && last.fg !== 'd' && last.fg === r[x].fg); o.end = end; return; }
        if (r[x].ghost || (o.desc && x > col + 6)) { o.desc = add(o.desc, str(r, x), o.vx === x && cut(o.dk, x)); o.dk = k; return; }
        const e = o.desc && second === o.vx ? ends(r, x) : r.length;
        o.label = `${o.label} ${str(r, x, e)}`; o.end = end;
        if (e < r.length) { o.desc = add(o.desc, str(r, e), cut(o.dk, second)); o.dk = k; }
      }
    });
    if (got.some((o) => !o.label)) return false;
    for (const { end, x, fg, vx, dk, ...o } of got) options.push(o);
    return true;
  }

  // ---- OpenCode (2.6) ---------------------------------------------------------
  //     Search models               esc       a field, empty; or a title, with
  //                                           "Search" in the next row; or a title
  //     Free                                  a group: bold
  //  ┃ ▪ build The default agent. …            ┃ highlighted, ▪ in use; what it is
  //     plan Read-only agent for …            in another colour
  // Drawn over the rest of its screen, which shows on both sides of it: only its
  // background tells where it ends. cells(y): agents.js rowCells of a row.
  // Its header: { y, x0, x1: of what is in it, edge: where its background begins,
  // ground: that, muted: the grey of its "esc", row }
  function opencodeHead(buf, rows, cells) {
    const base = buf.baseY;
    for (let y = base; y < base + rows; y++) {
      const r = [];
      for (const c of cells(buf, y)) r[c.x] = c;
      for (let x = 4; x + 2 < r.length; x++) {
        if (!(r[x] && r[x].ch === 'e' && r[x + 1] && r[x + 1].ch === 's' && r[x + 2] && r[x + 2].ch === 'c')) continue;
        const g = r[x].bg;
        let t = x + 3; // ("esc/enter")
        if (r[t] && r[t].ch === '/') while (r[t] && r[t].ch.trim()) t++;
        if (g === 'd' || (r[t] && r[t].ch.trim()) || (r[x - 1] && r[x - 1].ch.trim()) || (r[x - 2] && r[x - 2].ch.trim())) continue;
        let l = x; while (l > 0 && r[l - 1] && r[l - 1].bg === g) l--;
        let e = t - 1; while (r[e + 1] && r[e + 1].bg === g) e++;
        const edge = l;
        while (l < x && !(r[l] && r[l].ch.trim())) l++;
        if (l < x && l >= 4 && edge > 0 && e - t < 6) return { y, x0: l, x1: e + 1, edge, ground: g, muted: r[x].fg, row: r, end: x };
        break;
      }
    }
    return null;
  }
  function opencode(buf, rows, cells) {
    const base = buf.baseY;
    const at = (y) => { const r = []; if (y < base + rows) for (const c of cells(buf, y)) r[c.x] = c; return r; };
    const str = (r, a, b) => { let s = ''; for (let x = a; x < b; x++) s += r[x] ? r[x].ch : ''; return s; };
    const h = opencodeHead(buf, rows, cells);
    if (!h) return null;
    const { y: top, x0, x1, edge, ground, muted, row: head } = h;
    const title = str(head, x0, h.end).trim();
    const body = [];
    let submit = false, below = top + 1;
    for (let y = top + 1; y < base + rows; y++) {
      const r = at(y);
      below = y;
      if (!r[edge] || r[edge].bg !== ground) break;
      const words = str(r, x0, x1);
      if (!words.trim()) { body.push(null); continue; }
      const c = r[x0];
      const mark = r[edge].ch === '┃';
      if (/^\s{4,}Submit\s*$/.test(words)) { submit = true; continue; }
      if (!c || !c.ch.trim()) return null; // not a list
      // The label is in one colour, the words after it in another.
      let cut = x0;
      while (cut < x1 && (!r[cut] || !r[cut].ch.trim() || r[cut].fg === c.fg)) cut++;
      body.push({ label: str(r, x0, cut).trim(), desc: str(r, cut, x1).trim(), words: words.trim(), fg: c.fg, mark, bold: c.bold && !mark, muted: c.fg === muted && !mark, current: !!r[x0 - 2] && r[x0 - 2].ch.trim() !== '' });
    }
    while (body.length && !body[body.length - 1]) body.pop();
    // Under it, on a ground of its own, what else there is: "delete ctrl+d  copy c"
    // Where that is too wide, each wraps in a column of its own, also in the middle
    // of a word: "connect", "integratio", "n ctrl+a".
    const foot = [], under = [];
    for (let y = below; y < base + rows && y < below + 6; y++) {
      const r = at(y);
      if (!r[edge] || r[edge].bg === ground || !r[edge - 1] || r[edge].bg === r[edge - 1].bg) break;
      const row = str(r, x0, x1);
      if (!row.trim()) { if (under.length) break; continue; }
      for (const m of row.matchAll(/\S+(?: \S+)*/g)) {
        const col = under.find((c) => c.x === m.index);
        if (col) col.rows.push(m[0]); else under.push({ x: m.index, rows: [m[0]] });
      }
    }
    for (const { rows: part } of under) {
      const wide = Math.max(...part.map((t) => t.length));
      const all = part.reduce((a, b, k) => a + (part[k - 1].length === wide && !/\s/.test(part[k - 1]) && /^[a-z]/.test(b) && !/^(?:ctrl\+[a-z]|enter|space)$/.test(b) ? '' : ' ') + b);
      const m = /^(\S.{0,40}?) (ctrl\+[a-z]|enter|space|[a-z])$/.exec(all);
      if (m) foot.push({ label: capital(m[1]), key: m[2] === 'enter' ? '\r' : m[2] === 'space' ? ' ' : m[2].length === 1 ? m[2] : String.fromCharCode(m[2].charCodeAt(5) - 96), main: false, cancel: false });
    }
    const out = { note: '', level: null, toggles: [], up: false };
    const close = (label) => ({ label, key: '\x1b', main: false, cancel: true });
    const none = { label: '', desc: '', mark: false, bold: false, muted: true };
    const first = Math.max(0, body.findIndex(Boolean));
    const field = body[first] || none;
    const caret = buf.cursorY + base;
    const marked = body.some((b) => b && b.mark);
    if (submit) { // a line to type, a key for a service
      if (field === none) return null;
      return { ...out, title, options: [], pick: true, more: false, about: '', search: null, field: { name: '', text: field.muted ? '' : field.words, hint: field.muted ? field.words : '' }, actions: [{ label: 'Submit', key: '\r', main: true, cancel: false }, close('Cancel')] };
    }
    const typing = caret === top + 1 + first || /^search\b/i.test(field.label);
    if (!marked && head[x0].fg !== muted && caret !== top && !typing) { // only words
      if (!body.length || body.some((b) => b && /^[●○◌]$/.test(b.label))) return null;
      return { ...out, title, options: [], pick: true, more: false, about: '', search: null, text: body.slice(first).map((b) => (b ? b.words : '')), actions: [close('Close')] };
    }
    let search = null, name = title, list = body.slice(first);
    if (head[x0].fg !== muted && caret === top) { search = { text: title }; name = ''; } // (what was typed is where the name was)
    else if (head[x0].fg === muted) { search = { text: '' }; name = capital(title.replace(/^Search\s+/, '')); }
    else if (!field.mark && !field.bold && (typing || (field.muted && marked))) {
      search = { text: field.muted ? '' : `${field.label} ${field.desc}`.trim() };
      list = body.slice(first + 1);
      while (list.length && !list[0]) list.shift();
    }
    const options = [], said = [];
    let group = list.length && list[0] && !list[0].bold ? null : '', form = false;
    // (Under the list, in a colour of its own: more about the highlighted one.)
    const ink = (list.find((b) => b && !b.mark && !b.bold && !b.muted) || none).fg;
    let words = false;
    const told = [];
    for (const [k, b] of list.entries()) {
      if (!b) { words = false; continue; }
      if (options.length && !list[k - 1] && !b.bold && !b.muted && !b.mark && b.fg !== ink) words = true;
      if (words) { told.push(b.words); continue; }
      if (b.bold) { group = b.label; continue; }
      if (b.muted) { said.push(b.words); continue; }
      // (A form: "Format   ‹ markdown ›", a value to go through.)
      const v = b.mark && /^(\S.*?)\s{2,}‹\s*(.*?)\s*›?$/.exec(b.words);
      if (v) { form = true; b.label = v[1]; b.desc = v[2]; }
      options.push({ label: b.label, desc: b.desc, head: group, selected: b.mark, current: b.current });
    }
    // (Nothing found: the field is still there to change.)
    const empty = !options.length && !!search;
    if (!empty && options.filter((o) => o.selected).length !== 1) return null;
    if (options.some((o, k) => options.findIndex((x) => x.label === o.label) !== k)) for (const o of options) o.id = o.desc;
    if (form) for (const o of options) o.head = o.head || '';
    // (Enter is the tap, but in a form. Nothing is deleted from here: it would be
    // the highlighted one, and a tap opens a row.)
    const more = foot.filter((a) => (form || a.key !== '\r') && !/^(?:delete|remove)\b/i.test(a.label) && (options.length || /^(?:new|refresh|add|create)\b/i.test(a.label)));
    for (const a of more) a.main = a.key === '\r';
    more.sort((a, b) => b.main - a.main);
    return {
      ...out, title: name, options, pick: true, more: list.length >= Math.floor(rows / 2) - 7, ...(form ? { tapKey: RIGHT, form } : {}),
      about: empty ? said.join(' ') || 'Nothing matches.' : told.join(' '), search, actions: [...more, close('Cancel')],
    };
  }
  // The same from the text alone, for the server: is one open?
  const opencodeOpen = (lines) => lines.some((l) => /\S\s{3,}esc(?:\/enter)?(?:\s{2,}|\s*$)/.test(l));

  // ---- Antigravity (1.6.7) ------------------------------------------------------
  //   ─────────────
  //   >                                 its own box stays in view, and empty:
  //   ─────────────                     what is typed goes to the field below
  //   Switch Model
  //     Search: neon
  //             ────────────
  //   > Gemini Helium     (current)     or, in /config, a name and its value
  //     Gemini Hydrogen
  //     Effort  ◂  ●━━━━◉────○          moved with left / right
  //                low  medium  high
  //     [1-10 of 26 items]
  //   Keyboard: ↑/↓ navigate  ←/→ effort
  //     enter select  esc go back
  // Enter on a setting opens its values in between the others:
  //     Search: type to filter...
  //     Editor Mode                  default
  //     Show Tips
  //     > on (current)
  //       off
  //     Terminal Title               off
  // That is a card of its own; "parent" is the list it goes back to.
  const AGY_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  const AGY_RULE = /^─{12,}\s*$/;
  // The row with its keys, when something is open under its box; else -1. Of any
  // such page, also one that is no list.
  function agyFoot(lines) {
    let y = lines.length - 1;
    for (let said = 0; y >= 0; y--) {
      if (/^Keyboard: +\S/.test(lines[y])) return y;
      if (AGY_RULE.test(lines[y]) || (lines[y].trim() && ++said > 5)) return -1;
    }
    return -1;
  }
  const agyOpen = (lines) => agyFoot(lines) >= 0;
  const paragraphs = (list) => list.filter((p) => p.length).map((p) => p.join(' ')).join('\n');
  // The values of one setting; at: the highlighted one.
  function agyValues(body, at, parent) {
    const isValue = (r) => /^ {2}[> ] \S/.test(r || '');
    let from = at, to = at;
    while (isValue(body[from - 1])) from--;
    while (isValue(body[to + 1])) to++;
    const name = /^ {2}(\S.*?)\s*$/.exec(body[from - 1] || '');
    if (!name) return null;
    const options = body.slice(from, to + 1).map((r, k) => {
      const m = /^(.*?)(\s+\(current\))?$/.exec(r.slice(4).trim());
      return { label: m[1], desc: '', head: '', selected: from + k === at, current: !!m[2] };
    });
    if (new Set(options.map((o) => o.label)).size < options.length) return null;
    const about = [[]];
    let k = to + 1;
    while (k < body.length && body[k].trim()) k++; // (the settings after it)
    for (; k < body.length; k++) {
      if (!body[k].trim()) about.push([]);
      else if (!/^\s*\[\d+-\d+ of \d+ items\]\s*$/.test(body[k])) about[about.length - 1].push(body[k].trim());
    }
    return {
      title: name[1], parent: parent || 'Settings', note: '', options, pick: false, tapKey: '\r', more: false, up: false, below: false, level: null, toggles: [], about: paragraphs(about),
      search: null, actions: [{ label: 'Save', key: '\r', main: true, cancel: false }, { label: 'Back', key: '\x1b', main: false, cancel: true }],
      tabs: [], step: null, field: null, text: [], scrolls: false, any: true,
    };
  }
  function agy(lines) {
    const foot = agyFoot(lines);
    if (foot < 0) return null;
    let rule = foot - 1;
    while (rule >= 0 && !AGY_RULE.test(lines[rule])) rule--;
    // (With the keyboard up its top is out of sight, and the title with it.)
    const partial = rule < 0;
    const title = partial ? '' : lines[rule + 1].trim();
    const rows = lines.slice(partial ? 0 : rule + 2, foot);
    const at = rows.findIndex((r) => /^ {1,4}Search:(?: |$)/.test(r));
    if (!partial && (!title || at < 0)) return null; // (/help, /permissions: the screen, with keys)
    const search = at < 0 ? null : { text: rows[at].replace(/^ *Search: ?/, '').trim().replace(/^type to filter\.{3}$/, ''), on: true, key: '' };

    const body = rows.slice(at + 1).filter((r) => !/^\s+─+\s*$/.test(r));
    const open = body.findIndex((r) => /^ {2}> \S/.test(r));
    if (open >= 0) return agyValues(body, open, title);
    const sel = body.findIndex((r) => /^> \S/.test(r));
    const isRow = (r) => /^[> ] \S/.test(r || '');
    let from = sel, to = sel;
    while (sel >= 0 && isRow(body[from - 1])) from--;
    while (sel >= 0 && isRow(body[to + 1])) to++;
    const list = sel < 0 ? [] : body.slice(from, to + 1).map((r) => r.trimEnd());
    if (partial && !list.length) return null;
    // Where the second column starts: a name as long as its column leaves one space.
    const col = Math.max(-1, ...list.map((r) => { const m = /^..\S+(?: \S+)*? {2,}(?=\S)/.exec(r); return m ? m[0].length : -1; }));
    const wide = partial ? Infinity : lines[rule].trimEnd().length;
    const options = list.map((r, k) => {
      const cut = col > 0 && r[col - 1] === ' ' ? col : r.length;
      const current = r.slice(cut).trim() === '(current)';
      const desc = `${r.slice(cut).trim()}${cut < r.length && r.length >= wide ? '…' : ''}`; // (cut off at the edge)
      return { label: r.slice(2, cut).trim(), desc: current ? '' : desc, head: '', selected: from + k === sel, current };
    });
    if (new Set(options.map((o) => o.label)).size < options.length) return null;

    let level = null, up = false, below = false;
    const about = [[]];
    const rest = sel < 0 ? body : body.slice(to + 1);
    for (let k = 0; k < rest.length; k++) {
      const r = rest[k], n = /^\s*\[(\d+)-(\d+) of (\d+) items\]\s*$/.exec(r);
      if (!r.trim()) { about.push([]); continue; }
      if (n) { up = +n[1] > 1; below = +n[2] < +n[3]; continue; }
      if (/^\s+Effort\s.*[◉●○]/.test(r)) {
        const mark = r.indexOf('◉');
        const names = [...(rest[k + 1] || '').matchAll(/\S+/g)].map((m) => ({ name: m[0].toLowerCase(), at: m.index + m[0].length / 2 }));
        if (!names.length) return null;
        const values = names.map((x) => x.name);
        // (The line runs on past the last name: the edge of the screen cut the next.)
        const next = AGY_LEVELS[AGY_LEVELS.indexOf(values[values.length - 1]) + 1];
        if (/[─━]\s*$/.test(r) && next) values.push(next);
        // (No mark in view: it is past the edge as well.)
        const value = mark < 0 ? values[values.length - 1] : names.reduce((a, b) => (Math.abs(b.at - mark) < Math.abs(a.at - mark) ? b : a)).name;
        level = { name: 'Effort', value, values };
        k++;
        continue;
      }
      // (Some words it doesn't wrap: they end at the edge.)
      const cut = r.trimEnd().length >= wide && /^\s*[A-Z]/.test(rest[k + 1] || '');
      about[about.length - 1].push(cut ? `${r.trim()}…` : r.trim());
    }

    let keys = lines[foot].replace(/^Keyboard:/, '').trimEnd();
    for (let y = foot + 1; y < lines.length && lines[y].trim(); y++) keys += `  ${lines[y].trim()}`;
    // (On a narrow screen the row ends at its edge: "↑/↓ navigate  ←/→ change  enter".)
    const does = (k) => { const m = new RegExp(`(?:^| {2,})${k}(?: (\\S.*?))?(?= {2,}|$)`).exec(keys); return m ? m[1] || '' : null; };
    // A tap opens a setting. (Left and right would change it at once.)
    const settings = title ? title === 'Settings' : !level && options.some((o) => o.desc) && !options.some((o) => o.current);
    const actions = [];
    if (!settings && options.length && does('enter') !== null) actions.push({ label: capital(does('enter') || 'select'), key: '\r', main: true, cancel: false });
    actions.push({ label: 'Close', key: '\x1b', main: false, cancel: true });
    return {
      title, note: '', options, pick: settings, tapKey: '\r', more: up || below, up, below, level, toggles: [],
      about: settings && options.length ? '' : paragraphs(about), // (of the highlighted one: its own card has it)
      search, actions, tabs: [], step: null, field: null, text: [], scrolls: false, any: true, ...(partial ? { partial } : {}),
    };
  }

  // ---- a list longer than its window --------------------------------------------

  const same = (a, b) => a.label === b.label && (!a.id || !b.id || a.id === b.id) && (a.head === null || b.head === null || a.head === b.head);
  // The rows in view, put to what was seen of the list before. seen: rows in
  // order, or []. -> { rows, news: rows added, at: where the view starts } |
  // null: nothing in common (it wrapped round, or it is another list)
  function join(seen, view) {
    if (!seen.length) return { rows: view.slice(), news: view.length, at: 0 };
    // (The most they can have in common: rows may read alike.)
    let best = 0, s = 0;
    for (let t = -(view.length - 1); t < seen.length; t++) {
      let fits = true, n = 0;
      for (let k = 0; k < view.length && fits; k++) if (t + k >= 0 && t + k < seen.length) { fits = same(seen[t + k], view[k]); n++; }
      if (fits && n > best) { best = n; s = t; }
    }
    if (best) {
      const before = Math.max(0, -s), after = Math.max(0, s + view.length - seen.length);
      const rows = [...view.slice(0, before), ...seen, ...view.slice(view.length - after)];
      view.forEach((o, k) => { const y = s + k + before; rows[y] = { ...o, head: o.head === null ? rows[y].head : o.head }; });
      return { rows, news: before + after, at: s + before };
    }
    return null;
  }

  // ---- the card -------------------------------------------------------------------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const print = (p) => JSON.stringify([p.title, p.options, p.level, p.toggles.map((t) => t.on), p.search, p.actions.map((a) => a.label), p.tabs, p.step, p.field, p.text, p.note, p.about]);

  // el: its place in the page. io:
  //   read()       the picker on the screen now, or null
  //   type(keys)   keys into the terminal; false: not sent
  //   online()     toast(text)
  //   later(on)    the switch that the dialog doesn't have, with the key that
  //                confirms. -> what to call once the dialog is gone
  function create(el, io) {
    const $ = (c) => el.querySelector(`.${c}`);
    const make = (tag, cls, text) => { const e = document.createElement(tag); e.className = cls; if (tag === 'button') e.type = 'button'; if (text) e.textContent = text; return e; };
    const title = $('pk-title'), note = $('pk-note'), find = $('pk-find'), opts = $('pk-opts'), more = $('pk-more'), level = $('pk-level'), sw = $('pk-switches'), about = $('pk-about'), end = $('pk-end'), body = $('pk-body');
    const tabs = $('pk-tabs'), name = $('pk-name'), words = $('pk-text'), step = $('pk-step'), scroll = $('pk-scroll');
    const onTab = (p) => ((p.tabs || []).find((t) => t.on) || {}).label || '';
    const line = (p) => p.search || p.field || null; // what there is to type in
    // { p, parts: [rows seen], end: all of it was, gone: levels it doesn't have, drawn,
    //   later: the switch for later, on: as it is, set: as it was tapped,
    //   then: what io.later gave, while the key that confirms had no answer }
    let s = null;
    let tail = Promise.resolve(), jobs = 0, typed = 0;
    let turnNo = 0; // of the terminal it is for: what was begun in another one ends there
    const GONE = new Error('another terminal');
    // (Without its top: that is as it was. Not known: no card.)
    const whole = (p) => (!p || !p.partial ? p : s ? { ...p, title: s.title, tabs: s.p.tabs, note: s.p.note, search: p.search || s.p.search } : null);
    const read = () => whole(io.read());

    // A list opened in its middle and paged past its end goes on at its top:
    // that is a part of its own until the two meet.
    function take(p) {
      const fresh = !s || (p.title && s.title && p.title !== s.title) || onTab(p) !== onTab(s.p) || !!p.field !== !!s.p.field || (s.p.search ? s.p.search.text : '') !== (p.search ? p.search.text : '');
      const back = fresh && s && s.back;
      if (back && back.title === p.title && (back.p.search || {}).text === (p.search || {}).text) s = { ...back, drawn: '' };
      else if (fresh) {
        const list = s && p.parent && p.parent === s.title ? { ...s, scroll: body.scrollTop } : null;
        s = { title: p.title || (s && s.title) || '', parts: [], end: false, top: false, gone: new Set(), drawn: '', p, ...(list ? { back: list, scroll: 0 } : {}) };
      }
      // (Not every row says that it is on, and a cut one nothing at all.)
      const later = p.toggles.find((t) => t.later);
      if (later) { s.later = later; s.on = s.on || later.on; if (s.set === s.on) s.set = undefined; }
      else if (s.later) p = { ...p, toggles: [...p.toggles, s.later] };
      s.p = p;
      if (p.any && !p.unsure) { if (!p.up) s.top = true; if (!p.below) s.end = true; }
      if (!p.options.length) return;
      const k = s.parts.findIndex((x) => join(x, p.options));
      // (Without a key from here it is the list that changed: OpenCode fills
      // some in while they are open.)
      // (Another page of the same name comes in its place.)
      if (k < 0) { if (s.parts.length > 1 || !jobs || (p.any && !s.paging)) s.parts = []; s.parts.unshift(p.options.slice()); if (s.parts.length === 1) s.end = false; return; }
      s.parts[k] = join(s.parts[k], p.options).rows;
      if (s.parts.length === 2) { const both = meet(s.parts[0], s.parts[1]); if (both) { s.parts = [both]; s.end = true; } }
      for (const part of s.parts) for (const o of part) { const v = p.options.find((x) => same(x, o)); o.selected = !!v && v.selected; }
    }
    // a runs into b: its last rows are the first ones of b.
    function meet(a, b) {
      for (let n = Math.min(a.length, b.length); n > 0; n--) if (a.slice(-n).every((o, i) => same(o, b[i]))) return [...a, ...b.slice(n)];
      return null;
    }
    const rowsNow = () => [].concat(...s.parts);

    function draw() {
      const p = s.p, rows = rowsNow();
      const values = p.level ? p.level.values.filter((v) => !s.gone.has(v)) : [];
      const sig = JSON.stringify([s.title, p.note, rows.map((o) => [o.head, o.label, o.desc]), values, p.level && p.level.name, p.toggles.map((t) => t.label), p.actions.map((a) => a.label), p.pick, (p.tabs || []).map((t) => t.label), rows.map((o) => o.tick === undefined)]);
      if (sig !== s.drawn) {
        s.drawn = sig;
        title.textContent = s.title;
        note.textContent = p.note; note.hidden = !p.note;
        const scrolled = opts.scrollTop;
        let head = '';
        opts.replaceChildren(...rows.flatMap((o, i) => {
          const b = make('button', 'cc-opt pk-opt');
          b.dataset.pk = String(i);
          b.setAttribute('role', 'radio');
          if (o.tick !== undefined) b.setAttribute('role', 'checkbox');
          b.append(make('span', 'cc-opt-label', o.label));
          if (o.desc) b.append(make('span', 'cc-opt-desc', o.desc));
          const over = o.head && o.head !== head ? [make('div', 'pk-head', o.head)] : [];
          head = o.head || head;
          return [...over, b];
        }));
        opts.hidden = !rows.length;
        opts.scrollTop = scrolled;
        level.replaceChildren(...(p.level && values.length ? [
          ...(p.level.name !== s.title ? [make('div', 'pk-head', p.level.name)] : []),
          ...values.map((v) => { const b = make('button', 'pk-chip', v === 'xhigh' ? 'X-high' : capital(v)); b.dataset.level = v; b.setAttribute('role', 'radio'); return b; }),
        ] : []));
        level.setAttribute('aria-label', p.level ? p.level.name : '');
        level.hidden = !p.level;
        sw.replaceChildren(...p.toggles.map((t) => {
          const b = make('button', 'pk-switch');
          b.dataset.toggle = t.label; b.setAttribute('role', 'switch');
          const words = make('span', 'pk-words');
          words.append(make('span', 'cc-opt-label', t.label), make('span', 'cc-opt-desc'));
          b.append(words, make('span', 'pk-knob'));
          return b;
        }));
        sw.hidden = !p.toggles.length;
        tabs.replaceChildren(...(p.tabs || []).map((t) => { const b = make('button', '', t.label); b.dataset.tab = t.label; b.setAttribute('role', 'tab'); return b; }));
        tabs.hidden = !(p.tabs || []).length;
        end.replaceChildren(...p.actions.map((a) => { const b = make('button', a.main ? 'cc-menu-send' : 'cc-menu-more', a.label); b.dataset.act2 = a.key; return b; }));
      }
      // What changes in place: a button that is made again loses the finger on it.
      for (const b of opts.querySelectorAll('[data-pk]')) {
        const o = rows[+b.dataset.pk];
        b.setAttribute('aria-checked', String(o.tick !== undefined ? o.tick : p.pick ? !!o.current : !!o.selected));
        b.classList.toggle('pk-at', !!o.selected && p.pick && p.actions.some((a) => !a.cancel));
        b.classList.toggle('cc-opt-sel', p.pick ? !!o.current : !!o.selected);
        b.classList.toggle('pk-current', !!o.current);
      }
      for (const b of level.querySelectorAll('[data-level]')) b.setAttribute('aria-checked', String(b.dataset.level === p.level.value));
      p.toggles.forEach((t, i) => {
        const b = sw.children[i], d = b.querySelector('.cc-opt-desc');
        b.setAttribute('aria-checked', String(!t.later ? t.on : s.set === undefined ? s.on : s.set));
        if (d.textContent !== t.desc) d.textContent = t.desc;
      });
      if (about.textContent !== p.about) about.textContent = p.about;
      about.hidden = !p.about;
      more.hidden = !p.more || (p.any ? s.end && s.top : s.end);
      for (const b of tabs.children) {
        const on = b.dataset.tab === onTab(p);
        if (on && b.getAttribute('aria-selected') !== 'true') tabs.scrollLeft = b.offsetLeft - tabs.offsetLeft - 40;
        b.setAttribute('aria-selected', String(on));
      }
      const said = (p.text || []).join('\n');
      if (words.textContent !== said) words.textContent = said;
      words.hidden = !said;
      scroll.hidden = !p.scrolls;
      step.hidden = !p.step;
      if (p.step && step.children[1].textContent !== p.step.value) step.children[1].textContent = p.step.value;
      if (p.step) step.setAttribute('aria-label', p.step.name);
      const l = line(p);
      find.hidden = !l;
      find.type = p.field ? 'text' : 'search';
      find.setAttribute('enterkeyhint', p.field ? 'done' : 'search');
      name.textContent = p.field ? p.field.name : ''; name.hidden = !name.textContent;
      find.setAttribute('aria-label', (p.field && (p.field.name || s.title)) || 'Search the list');
      if (l && document.activeElement !== find && !jobs && !typed) find.value = l.text;
      const ph = p.field ? (p.field.text ? '' : p.field.hint) : `Search${s.title ? ` ${s.title.toLowerCase().replace(/^(?:switch|select) /, '')}` : ''}`;
      if (find.placeholder !== ph) find.placeholder = ph;
      if (s.scroll !== undefined) { body.scrollTop = s.scroll; s.scroll = undefined; }
    }

    function show(p0) {
      const p = whole(p0);
      if (!p) { if (!el.hidden) { el.hidden = true; clearTimeout(typed); typed = 0; if (document.activeElement === find) find.blur(); } const then = s && s.then; s = null; if (then) then(); return; }
      const opened = el.hidden;
      take(p);
      if (opened) { find.value = line(p) ? line(p).text : ''; s.drawn = ''; }
      el.hidden = false;
      draw();
      if (opened) { const c = opts.querySelector('.cc-opt-sel'); opts.scrollTop = c ? c.offsetTop - opts.offsetTop - 60 : 0; }
    }

    // Keys, then the screen once ok(picker) holds and it stands still. -> the
    // picker; null: it closed; false: nothing came of it.
    async function press(keys, ok, ms = io.online() ? 3000 : 10000) {
      const mine = turnNo;
      if (keys && !io.type(keys)) return false;
      const until = performance.now() + ms;
      let last = '', gone = 0;
      while (gone || performance.now() < until) {
        await sleep(30);
        if (mine !== turnNo) throw GONE;
        const p = read();
        if (!p) { last = ''; if (!gone) gone = performance.now(); else if (performance.now() - gone > 500) return null; continue; }
        gone = 0;
        const now = print(p);
        if (now === last && ok(p)) { if (s) take(p); return p; }
        last = now;
      }
      return false;
    }
    const still = () => press('', () => true);
    // One thing after the other: a Save waits for the tap before it.
    function job(b, run) {
      if (b) { if (b.getAttribute('aria-busy')) return; b.setAttribute('aria-busy', 'true'); }
      jobs++;
      const mine = turnNo;
      tail = tail.then(() => { if (mine !== turnNo) throw GONE; return run(); }).then((r) => { if (r === false) io.toast(io.online() ? 'No answer from the agent yet — tap again to retry' : 'Waiting for the connection…'); }, () => {})
        .then(() => { if (b) b.removeAttribute('aria-busy'); if (mine !== turnNo) return; jobs--; if (s && !el.hidden) draw(); });
    }
    // Another terminal is shown.
    function reset() {
      turnNo++; jobs = 0; tail = Promise.resolve();
      show(null);
    }

    // The highlight onto an option. -> the picker, null or false
    // At once first, by the rows seen; if that ends elsewhere, one at a time,
    // until it is there or comes by the same row again.
    async function go(o) {
      let p = await still(), lost = 0;
      const been = [], sel = (x) => x.options.find((y) => y.selected);
      for (let i = 0, once = true; p && i < 80; i++) {
        const now = sel(p);
        if (now && same(now, o)) return p;
        if (!now && ++lost > 4) return false;
        // (The cursor is in the field, or on the pages.)
        if (!now) { const q = await press(DOWN, (x) => x.options.some((y) => y.selected), 800); if (q === null) return null; p = q || await still(); continue; }
        const rows = rowsNow(), a = rows.findIndex((x) => same(x, now)), b = rows.findIndex((x) => same(x, o));
        const by = a < 0 || b < 0 ? 1 : b - a;
        const next = once ? await press((by > 0 ? DOWN : UP).repeat(Math.abs(by)), (x) => same(sel(x) || {}, o), 1000)
          : await press(by < 0 ? UP : DOWN, (x) => !!sel(x) && !same(sel(x), now), 700);
        if (next === null) return null;
        if (!once && (!next || been.some((x) => same(x, now)))) return false;
        if (!once) been.push(now);
        once = false;
        p = next || await still();
      }
      return p ? false : p;
    }
    async function take1(o) {
      const p = await go(o);
      if (!p) return p;
      const was = p.title;
      // (Not every row does something: then nothing changes.)
      if (p.any || p.form) { const a = print(p); const q = await press(p.tapKey, (x) => print(x) !== a, 1500); return q === false && io.online() ? p : q; }
      return press('\r', (x) => x.title !== was || (x.options.find((y) => y.current) || {}).label === o.label);
    }
    async function setLevel(v) {
      let p = await still();
      const seenOnes = new Set();
      while (p && p.level && p.level.value !== v) {
        const from = p.level.value, order = s.p.level.values;
        if (seenOnes.has(from)) break;
        seenOnes.add(from);
        const next = await press(order.indexOf(v) > order.indexOf(from) ? RIGHT : LEFT, (x) => !!x.level && x.level.value !== from, 1500);
        if (next === null) return null;
        if (!next) break;
        p = next;
      }
      if (!p) return p;
      if (p.level && p.level.value !== v && s) { s.gone.add(v); io.toast(`${capital(v)} is not on offer here`); }
      return p;
    }
    // A page of it: the arrows, unless the cursor is where they do something else
    // (a field, a list). Up from there first.
    async function setTab(label) {
      let p = await still();
      for (let i = 0; p && i < 12 && onTab(p) !== label; i++) {
        const all = p.tabs.map((t) => t.label), was = onTab(p), k = all.indexOf(label);
        if (k < 0) return p;
        const key = k > all.indexOf(was) ? RIGHT : LEFT, ok = (x) => onTab(x) !== was;
        // (On a row "auto ›" the right arrow opens that.)
        const at = p.options.findIndex((o) => o.selected);
        if (at >= 0 || (p.search && p.search.on)) { const up = await press(UP.repeat(Math.max(0, at) + (p.up ? 40 : 0) + 2), (x) => !x.options.some((o) => o.selected), 900); if (up === null) return null; p = up || p; }
        // (What was typed in its field keeps the arrows there.)
        if (p.search && p.search.on && p.search.text) { const c = await press('\x1b', (x) => !x.search || !x.search.text, 900); if (c === null) return null; p = c || p; }
        // Out of the field: up to the pages, or where that does nothing down to the list.
        for (const k of [UP, DOWN]) if (p.search && p.search.on) { const c = await press(k, (x) => !x.search || !x.search.on, 400); if (c === null) return null; p = c || p; }
        let q = await press(key, ok, 700);
        if (q === false) {
          q = await press(UP, () => true, 700);
          if (q) q = await press(key, ok, 900);
        }
        if (!q) return q;
        p = q;
      }
      return p;
    }
    async function setStep(by) {
      const p = await still();
      if (!p || !p.step) return p;
      const was = p.step.value;
      const q = await press(by > 0 ? RIGHT : LEFT, (x) => !!x.step && x.step.value !== was, 900);
      return q === false && io.online() ? p : q; // (the end of it)
    }
    async function turn(by) {
      const p = await still();
      if (!p || !p.text) return p;
      const was = p.text.join('\n');
      const q = await press((by > 0 ? DOWN : UP).repeat(8), (x) => !!x.text && x.text.join('\n') !== was, 900);
      return q === false && io.online() ? p : q;
    }
    // Esc leaves its field first; the button is to leave the dialog.
    async function leave() {
      let p = await still();
      for (let i = 0; p && i < 3; i++) {
        const was = print(p), t = p.title, inField = !!p.search && (p.search.on || !!p.search.text);
        const q = await press('\x1b', (x) => print(x) !== was, 1500);
        if (!q || !inField || q.title !== t) return q;
        p = q;
      }
      return p;
    }
    async function page() {
      let p = await still();
      if (!p) return p;
      const had = rowsNow().length;
      if (p.any ? p.up && s.end && !s.top : p.up) { // (Claude says which way there is more.)
        if (p.any) p = await go(p.options[0]);
        for (let i = 0; p && p.up && i < 30; i++) { const a = p.options.find((o) => o.selected).label; p = await press(UP, (x) => (x.options.find((o) => o.selected) || {}).label !== a, 1500); }
        return p;
      }
      // To the last row in view, then on, one by one: a list goes round at its
      // end, and rows passed in one go would not be seen.
      const last = p.options[p.options.length - 1];
      p = await go(last);
      const size = p ? p.options.length : 0;
      if (s) s.paging = true;
      for (let i = 0; p && s && !s.end && i < Math.max(size, 6) && rowsNow().length < had + Math.max(size, 6); i++) {
        const at = p.options.find((o) => o.selected), top = p.options[0];
        p = await press(DOWN, (x) => !same(x.options.find((o) => o.selected), at), 1500);
        // Round again, to a top that was seen: that was all.
        const round = p && s && ((s.parts.length === 1 && p.options[0].selected && !same(p.options[0], top)) || (rowsNow().length === had && same(p.options.find((o) => o.selected) || {}, rowsNow()[0])));
        if (round) { s.end = true; if (p.unsure) s.top = true; }
        else if (p === false && s && s.p.unsure) { s.end = s.top = true; p = s.p; } // (it stays at its last row)
      }
      if (s) s.paging = false;
      return p;
    }
    async function search(text) {
      let p = await still();
      if (!p || !line(p) || line(p).text === text) return p;
      if (p.search && p.search.on === false) {
        // The cursor is in the list or on the pages: into the field with it, or
        // some of the keys go elsewhere.
        const on = (x) => !!x.search && x.search.on, at = p.options.findIndex((o) => o.selected);
        let q = p.search.key ? await press(p.search.key, on, 900) : at >= 0 ? await press(UP.repeat(at + (p.up ? 40 : 0) + 1), (x) => on(x) || !x.options.some((o) => o.selected), 900) : p;
        for (let i = 0; i < 2 && q !== null && !(q && on(q)); i++) q = await press(DOWN, on, 700);
        if (!q) return q;
        p = q;
        if (line(p).text === text) return p;
      }
      // (Of a long one only the end shows.)
      const n = Math.max([...line(p).text].length, p.field ? s.sent || 0 : 0);
      if (p.field && s) s.sent = [...text].length;
      return press('\x7f'.repeat(n) + text, (x) => !!line(x) && (line(x).text === text.trim() || (!!x.search && line(x).text === text.trim().replace(/^\//, '')) || (!!x.field && text.length > 24)), 3000);
    }

    function tap(b) {
      if (!s) return;
      const d = b.dataset;
      typing(true); // (what was typed goes first)
      if (d.tab) { job(b, () => setTab(d.tab)); return; }
      if (d.step) { job(b, () => setStep(+d.step)); return; }
      if (d.scroll) { job(b, () => turn(+d.scroll)); return; }
      if (d.pk !== undefined) { const o = rowsNow()[+d.pk]; if (o) job(b, async () => { if (s && s.p.pick) return take1(o); const p = await go(o); if (s) s.want = p ? null : o; return p; }); return; }
      if (d.level) { job(b, () => setLevel(d.level)); return; }
      if (d.toggle) {
        if (s.later && s.later.label === d.toggle) { job(b, async () => { if (s) { s.set = s.set === undefined ? !s.on : undefined; s.then = null; } }); return; }
        job(b, async () => { const p = await still(); const t = p && p.toggles.find((x) => x.label === d.toggle); return t ? press(t.key, (x) => (x.toggles.find((y) => y.label === d.toggle) || {}).on === !t.on) : p; });
        return;
      }
      if (d.act2) {
        const label = b.textContent;
        job(b, async () => {
          // The same key can come to mean something else (Enter on "max").
          let p = await still();
          const a = p && p.actions.find((x) => x.label === label);
          // It takes the highlighted row: that has to be the one that was tapped.
          if (a && a.main && s && s.want) { p = await go(s.want); if (!p) return p; s.want = null; }
          if (a && p.any && a.cancel) return leave();
          // (One that is not the way out, like "Favorite": the list stays open.)
          if (a && (p.any || (p.pick && !a.main && !a.cancel))) { const was = print(p); const q = await press(a.key, (x) => print(x) !== was, 2500); return q === false && io.online() ? p : q; }
          if (!a) return p;
          if (s) s.then = null;
          if (!io.type(a.key)) return false;
          const then = !a.cancel && s && s.set !== undefined ? io.later(s.set) : null;
          const r = await press('', () => false).catch((e) => { if (then) then(); throw e; }); // (another terminal: it says so)
          if (r === null && then) then();
          if (r === false && s) s.then = then; // (a slow link: it may still close)
          return r;
        });
        return;
      }
      if (d.more) job(b, page);
    }
    function typing(now) {
      if (now && !typed) return;
      clearTimeout(typed);
      const run = () => { typed = 0; const text = find.value.replace(/[\x00-\x1f\x7f]/g, ''); job(null, () => search(text)); };
      if (now) run(); else typed = setTimeout(run, 250);
    }
    find.addEventListener('input', () => typing());
    find.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); typing(true); find.blur(); } });
    return { show, tap, reset };
  }

  return { claude, opencode, opencodeHead, opencodeOpen, agy, agyOpen, join, create };
});
