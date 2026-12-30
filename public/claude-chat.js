// Chat view transcript mode (#144 phase 2): a Claude window rendered as real
// message bubbles from Claude Code's own transcript (GET /api/chat), instead of
// the terminal's screen. Your prompts on the right, replies as markdown, tool
// calls as collapsible one-line chips. It is ordinary page text, so a phone
// scrolls it natively, with inertia, at any font size.
//
// The live screen still matters for what the transcript can't show: a
// permission prompt or menu waiting for an answer, and the "working" line.
// parseMenu / findWorking read those from the terminal's screen text so the
// chat view can offer them as buttons and a status line.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthClaude = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  // --- markdown: escape first, then a small, safe subset -------------------
  // Fenced code, headings, lists, quotes, simple tables, paragraphs; inline
  // code, bold, italic, links (http/https only). Nothing in the source can
  // produce a tag or attribute of its own: all text is escaped before any
  // markup is added, and link targets are re-escaped into the attribute.
  // File paths become tappable (#144): the finders live in chat-view.js.
  let finders = null;
  function links() {
    if (finders) return finders;
    if (typeof self !== 'undefined' && self.HearthChat) finders = self.HearthChat.findPaths ? self.HearthChat : null;
    else { try { finders = require('./chat-view.js'); } catch (_) { /* text without links */ } }
    return finders;
  }
  // Column widths (table-fit.js); without it tables still scroll.
  let fitter = null;
  function tables() {
    if (fitter) return fitter;
    if (typeof self !== 'undefined' && self.HearthTables) fitter = self.HearthTables;
    else if (typeof require === 'function') { try { fitter = require('./table-fit.js'); } catch (_) { /* as wide as the words */ } }
    return fitter;
  }
  const strong = (s) => s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
  const fileLink = (path, html, attrs) => `<a class="file-link" href="#" data-path="${esc(path)}"${attrs || ''}>${html}</a>`;
  function inline(s) {
    const codes = [];
    const files = [];
    const paths = [];
    const urls = [];
    const f = links();
    s = s.replace(/[\u0000-\u0004]/g, ''); // they mark places below
    s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
    if (f) {
      // [the bracket](cad/bracket.step): the label is the link. The web's are
      // done further down.
      s = s.replace(/!?\[([^\[\]\n]{0,300})\]\((<[^<>\n]{1,1024}>|[^()\n]{1,1024}(?:\([^()\n]{0,200}\)[^()\n]{0,200})?)\)/g, (all, label, to) => {
        const target = f.linkTarget(to);
        if (!target) return all;
        const plain = label.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[+i]).trim() || target;
        // A label that is not the name says too little when the file is missing.
        files.push(fileLink(target, strong(esc(plain)), plain === target ? '' : ' data-label="1"'));
        return `\u0003${files.length - 1}\u0003`;
      });
      // Bare URLs (a markdown link's target excepted), then plain-text paths,
      // outside code spans: swapped for placeholders so the markup passes
      // below can't touch them.
      const swap = (hits, list, mark, key) => {
        let out = '', last = 0;
        for (const h of hits) {
          out += s.slice(last, h.from) + mark + list.length + mark;
          list.push([h[key], s.slice(h.from, h.to)]);
          last = h.to;
        }
        s = out + s.slice(last);
      };
      swap(f.findUrls(s), urls, '\u0002', 'url');
      swap(f.findPaths(s), paths, '\u0001', 'path');
    }
    s = esc(s);
    s = s.replace(/\[([^\[\]\n]{1,1000})\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a class="web-link" href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`);
    s = strong(s);
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => {
      const c = codes[+i];
      if (f && !/\s/.test(c) && f.looksLikePath(c)) return `<code class="file-link" data-path="${esc(c)}">${esc(c)}</code>`;
      return `<code>${f && f.findPaths(c).length ? f.linkText(c) : esc(c)}</code>`;
    });
    s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => fileLink(paths[+i][0], esc(paths[+i][1])));
    s = s.replace(/\u0002(\d+)\u0002/g, (_, i) => `<a class="web-link" href="${esc(urls[+i][0])}" target="_blank" rel="noopener noreferrer">${esc(urls[+i][0])}</a>`);
    s = s.replace(/\u0003(\d+)\u0003/g, (_, i) => files[+i]);
    return s;
  }

  function table(lines) {
    // "\|" is a pipe in a cell, also in code; two backslashes are not its escape.
    const cells = (l) => {
      const c = l.trim().replace(/^\|/, '').replace(/\\.|\|/g, (m) => (m === '|' ? '\n' : m === '\\|' ? '|' : m)).split('\n');
      if (c.length > 1 && !c[c.length - 1]) c.pop(); // after the closing pipe
      return c.map((t) => t.trim());
    };
    const head = cells(lines[0]);
    const body = lines.slice(2).map(cells);
    // How wide the columns must be goes by the text without its marks.
    const plain = (c) => c.replace(/\]\([^()\s]*\)|[`*[\]]/g, '');
    const f = tables() ? tables().fit([head, ...body].map((r) => r.map(plain))) : { cols: [], pin: false, cell: () => '' };
    const cls = (...names) => { const s = names.filter(Boolean).join(' '); return s && ` class="${s}"`; };
    return `<div class="cc-table-wrap"><table${cls(f.pin && 'tf-pin')}><thead><tr>` + head.map((c, i) => `<th${cls(f.cols[i], f.cell(plain(c)))}>${inline(c)}</th>`).join('')
      + '</tr></thead><tbody>' + body.map((r) => '<tr>' + r.map((c, i) => `<td${cls(i >= head.length && f.cols[i], f.cell(plain(c)))}>${inline(c)}</td>`).join('') + '</tr>').join('')
      + '</tbody></table></div>';
  }

  const isTree = (line) => { const f = links(); return !!f && line.length < 1000 && f.TREE_RE.test(line); };
  function renderMarkdown(src, depth = 0) {
    const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    let html = '';
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const fence = /^\s*(```+|~~~+)\s*([\w+-]*)\s*$/.exec(line);
      if (fence) {
        const close = fence[1];
        const body = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(close)) body.push(lines[i++]);
        i++; // closing fence
        html += `<pre class="cc-code"><code>${esc(body.join('\n'))}</code></pre>`;
        continue;
      }
      if (!line.trim()) { i++; continue; }
      // A tree of folders drawn outside a code block: its columns say what is
      // in what. The line above names the folder it is of.
      if (isTree(line) || (/^\s*[^\s|>]+\s*$/.test(line) && isTree(lines[i + 1] || ''))) {
        const t = [lines[i++]];
        while (i < lines.length && isTree(lines[i])) t.push(lines[i++]);
        html += `<pre class="cc-code"><code>${esc(t.join('\n'))}</code></pre>`;
        continue;
      }
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) { const n = Math.min(6, h[1].length + 2); html += `<h${n}>${inline(h[2])}</h${n}>`; i++; continue; }
      if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) { html += '<hr>'; i++; continue; }
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        const t = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) t.push(lines[i++]);
        html += table(t);
        continue;
      }
      if (depth < 20 && /^\s*>\s?/.test(line)) { // deeper ones stay text
        const q = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
        html += `<blockquote>${renderMarkdown(q.join('\n'), depth + 1)}</blockquote>`;
        continue;
      }
      const li = /^(\s*)([-*+]|\d{1,3}[.)])\s+/;
      if (li.test(line)) {
        const ordered = /\d/.test(li.exec(line)[2]);
        const items = [];
        while (i < lines.length && (li.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
          if (li.test(lines[i])) items.push(lines[i].replace(li, ''));
          else items[items.length - 1] += ' ' + lines[i].trim();
          i++;
        }
        const tag = ordered ? 'ol' : 'ul';
        html += `<${tag}>` + items.map((t) => `<li>${inline(t)}</li>`).join('') + `</${tag}>`;
        continue;
      }
      const para = [];
      while (i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s|>|\|)/.test(lines[i]) && !li.test(lines[i])
        && !(para.length && (isTree(lines[i]) || (/^\S+$/.test(lines[i].trim()) && isTree(lines[i + 1] || ''))))) para.push(lines[i++]);
      if (!para.length) { para.push(lines[i++]); }
      html += `<p>${para.map(inline).join('<br>')}</p>`;
    }
    return html;
  }

  // --- the live screen -----------------------------------------------------
  const BOX = /^[\s│┃|]+|[\s│┃|]+$/g;
  const RULE = /^[\s─━═▔▁╭╮╰╯┌┐└┘]*$/;

  // A menu waiting for an answer: numbered options with a selection marker
  // (❯ or >) on one of them, near the bottom of the screen. The marker is what
  // tells a live menu from a numbered list in Claude's reply text.
  // lines: plain text rows of the screen, top to bottom.
  // opts.markers: other selection glyphs to accept (agent adapters: Gemini
  // CLI marks its choice with "●").
  // -> { question, options: [{ n, label, desc, selected }], above, below } or
  // null. above, below: the list goes on that way, out of sight.
  //
  // With tick boxes, where more than one may be picked:
  //   ❯ 1. [✔] Bracket       Claude Code, Gemini CLI: its number ticks it
  //     2. [ ] Lid
  //        Submit            "Next", "Done"; Gemini's scrolls out of sight
  //   ❯ [✓] 1. Bracket       Qwen Code: only Space does, on the row it is at,
  //     [ ] 2. Lid           and Enter submits from anywhere
  // -> also { multi: true, space, done: { label, selected } or null }, and
  // options have checked, and custom for the row that takes a text of one's own.
  const BOXED = '\\[[ xX✓✔]\\]|[☐☑☒]';
  const optRe = (markers) => new RegExp(`^\\s*[│┃|]?\\s*([${markers.replace(/[\]\\^-]/g, '\\$&')}])?\\s*(?:([↑↓])\\s+)?(?:(${BOXED})\\s+)?(\\d{1,2})[.)](?:\\s+|(?=>\\s))(.*?)\\s*[│┃|]?\\s*$`);
  const OPT_RE = optRe('❯›>');
  const BOX_RE = new RegExp(`^(${BOXED})(?:\\s+|$)`);
  const TICKED = /[xX✓✔☑☒]/;
  const CUSTOM_RE = /^(?:type something|something else|other\b|enter a custom value|type your own)/i;
  const DONE_RE = /^([❯›>●]\s+)?(submit|next|done|confirm|finish)$/i;
  // Qwen Code's text row on a narrow screen: "❯ [✓]  > glue", "  5." under it.
  function joinOwnRow(lines) {
    const y = lines.findIndex((l, k) => /^\s*\d{1,2}[.)]\s*$/.test(l) && k && /^\s*❯(?:\s*\[[ ✓]\])?\s+>(?:\s|$)/.test(lines[k - 1]));
    if (y < 0) return lines;
    const m = /^(\s*❯(?:\s*\[[ ✓]\])?)\s+>(?:\s+(.*))?$/.exec(lines[y - 1]);
    if (!m) return lines;
    const out = lines.slice();
    out[y - 1] = `${m[1]} ${lines[y].trim()} > ${m[2] || ''}`.trimEnd();
    out.splice(y, 1);
    return out;
  }
  function parseMenu(all, cfg) {
    const lines = joinOwnRow(all.map((l) => l.replace(/\s+[█▓▒░▐]\s*$/, ''))); // (a scroll bar at the edge)
    const OPT = cfg && cfg.markers ? optRe(cfg.markers) : OPT_RE;
    const unbox = (l) => l.replace(/[│┃|]/g, ' ');
    const indent = (l) => unbox(l).search(/\S/);
    const low = Math.max(0, lines.length - 40);
    const found = []; // bottom-up
    let deep = [];    // indented lines since the option below: the next option's description
    let gap = 0;
    let col = -1;     // column of the option numbers
    let done = null;  // the row that sends the ticked ones
    let more = 0;     // "+2 more options"
    let arrow = false; // "▼" under the list
    for (let y = lines.length - 1; y >= low; y--) {
      const line = lines[y];
      const m = OPT.exec(line);
      if (m && m[5]) {
        const c = unbox(line).search(/\d{1,2}[.)]/);
        const own = deep.filter((d) => d.i > c + 1).map((d) => d.t);
        const box = m[3] || (BOX_RE.exec(m[5]) || [])[1] || '';
        const whole = m[3] || !box ? m[5] : m[5].replace(BOX_RE, '');
        const text = whole === '>' ? 'Type something...' : whole.replace(/^>\s+(?=\S)/, '');
        // Label and description share a line when there's room ("Opus  For
        // complex work"); a narrow screen wraps the description below.
        const split = /^(.*?\S)\s{2,}(\S.*)$/.exec(text);
        const label = split ? split[1] : text;
        const desc = [split ? split[2] : '', ...own.reverse()].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
        found.push({ y, n: +m[4], label, desc, selected: !!m[1], box, first: !!m[3], own: text !== whole, more: m[2] || '' });
        col = c;
        deep = [];
        gap = 0;
        if (+m[4] === 1) break;
        continue;
      }
      const t = line.replace(BOX, '').trim();
      const i = indent(line);
      if (!found.length && t) {
        const d = DONE_RE.exec(t);
        if (d) { done = { label: d[2], selected: !!d[1], under: deep }; deep = []; continue; }
        const plus = /^\+(\d+) more options?\b/.exec(t);
        if (plus) more = +plus[1];
        if (/^[▼▽]$/.test(t)) { arrow = true; continue; }
      }
      if (t && i > (col >= 0 ? col + 1 : 5)) { if (deep.length < 12) deep.push({ i, t }); continue; }
      if (!found.length) { if (t) deep = []; continue; }
      // Anything else between options: a blank line or two, at most.
      if (++gap > 2) break;
    }
    if (found.length < 2) return parseNavMenu(lines);
    const opts = found.reverse();
    const from = opts[0].n;
    const over = opts[0].y > 0 ? lines[opts[0].y - 1].replace(BOX, '').trim() : '';
    const above = from > 1 && (opts[0].more === '↑' || more > 0 || /^[▲△]$/.test(over));
    const multi = opts.every((o) => o.box);
    // (A numbered text over an arrow-key menu, or over "Press Enter to continue".)
    if ((from > 1 && !above) || opts.some((o, k) => o.n !== from + k)
      || !(opts.some((o) => o.selected) || (multi && done && done.selected))) return parseNavMenu(lines);
    const last = opts[opts.length - 1];
    const menu = {
      question: /^submit answers$/i.test(opts[0].label) ? menuReview(lines, opts[0].y) : menuQuestion(lines, opts[0].y),
      options: opts.map(({ n, label, desc, selected }) => ({ n, label, desc, selected })),
      ...(/^submit answers$/i.test(opts[0].label) ? { enter: true } : {}), // (its numbers do nothing in Qwen Code)
      above, below: last.more === '↓' || more > from - 1 || (arrow && !(multi && done)),
    };
    menu.options.forEach((o, k) => { if (opts[k].own || (multi && CUSTOM_RE.test(o.label))) o.custom = true; });
    if (!multi) { // "Next", "Done": the last one's description after all
      if (done) menu.options[opts.length - 1].desc = [last.desc, done.label, ...done.under.map((d) => d.t).reverse()].filter(Boolean).join(' ');
      return menu;
    }
    menu.options.forEach((o, k) => { o.checked = TICKED.test(opts[k].box); });
    return Object.assign(menu, { multi: true, space: opts[0].first, done: done && { label: done.label, selected: done.selected } });
  }

  // A list longer than its window on the screen: what was seen of it so far.
  // seen: the last result for this list, or null. -> { question, multi, space,
  // options, more: is there more to see? , label: of the button that sends }
  function mergeMenu(seen, menu) {
    const same = !!seen && seen.question === menu.question && seen.multi === !!menu.multi
      && menu.options.every((o) => { const b = seen.options.find((x) => x.n === o.n); return !b || b.custom || b.label === o.label; });
    const all = new Map(same ? seen.options.map((o) => [o.n, { ...o, selected: false }]) : []);
    for (const o of menu.options) {
      const b = all.get(o.n);
      all.set(o.n, { ...o, ...((b && b.custom) || CUSTOM_RE.test(o.label) ? { custom: true } : {}) });
    }
    const options = [...all.values()].sort((a, b) => a.n - b.n);
    // Gemini's "All of the above" ticks those out of sight too.
    if (menu.multi && options.some((o) => o.checked && /^all of the above$/i.test(o.label))) for (const o of options) if (!o.custom) o.checked = true;
    const end = (same && seen.end) || !menu.below;
    const holes = options[0].n > 1 || options.some((o, k) => k && o.n !== options[k - 1].n + 1);
    return {
      question: menu.question, multi: !!menu.multi, space: !!menu.space, options, end, more: holes || !end,
      label: (menu.done && menu.done.label) || (same && seen.label) || 'Submit',
    };
  }

  // Over "Submit answers": what they are, a line each.
  function menuReview(lines, top) {
    const out = [];
    for (let y = top - 1, gap = 0; y >= Math.max(0, top - 24); y--) {
      const t = lines[y].replace(BOX, '').trim();
      if (!t) { if (out.length && out[0].includes(':') && !/:$/.test(out[0]) && ++gap) break; continue; }
      if (RULE.test(t) || /^your answers:$|[✓✔].*\bsubmit\W*$/i.test(t)) break; // the tabs
      out.unshift(t.replace(/\s+/g, ' '));
    }
    return out.join('\n').slice(0, 600);
  }

  // The question. Paragraphs above the options, nearest first, up to the
  // dialog's edge: the nearest one that asks ("Do you trust the files in
  // this / folder?", wrapped at phone width: rejoined) wins; else the top
  // line of the nearest one ("Select model" over its explanation).
  function menuQuestion(lines, top) {
    const paras = [];
    let cur = null;
    for (let y = top - 1; y >= Math.max(0, top - 16); y--) {
      let t = lines[y].replace(BOX, '').trim();
      if (/^[▲▼△▽]/.test(t) || /^\(select all that apply\)$/i.test(t)) continue; // more of the list that way
      if (RULE.test(t) && t) break;           // the dialog's top edge
      t = t.replace(/^[>?]\s+(?=[A-Z])/, '').replace(/\s{4,}\S.*$/, ''); // "> Select Theme      Preview"
      if (/^[❯›>]\s/.test(t)) break;          // the echoed prompt above the picker
      if (!t) { cur = null; continue; }
      if (!cur) { cur = []; paras.push(cur); }
      cur.unshift(t);
    }
    const asks = paras.find((p) => /\?\s*$/.test(p.join(' ')));
    if (!asks && paras[0] && /^(?:\d+\s|[+\-●○◆]\s)/.test(paras[0][0])) { // a sample or a list, not words
      const pick = pickLine(lines, top, 18);
      if (pick) return pick.slice(0, 160);
    }
    return asks ? asks.join(' ').replace(/\s+/g, ' ').slice(0, 160) : (paras[0] ? paras[0][0] : '');
  }

  // A menu without numbers, answered with the arrow keys and Enter -- Claude
  // Code's folder-trust prompt:
  //    > No, exit
  //      Yes, I trust this folder
  //
  //    Enter to confirm · Esc to cancel
  // The footer tells a live menu from quoted text. Without one (the theme
  // picker of a first start, in some versions) it takes the heavy marker, a
  // question over it that asks for a choice, and nothing under it but a
  // preview. A page that only waits for Enter is a menu of one.
  // -> { question, nav: true, options } or null; option n is its position, and
  // picking one takes |n - selected| arrow presses.
  const FOOT = /^\(?(?:(?:press|use) )?enter to (?:confirm|select|continue)\b/i;
  const CHOOSE = /^(?:choose|select|pick|which|how|what|do you|would you|are you)\b|\?$/i;
  function parseNavMenu(all) {
    let end = all.length;
    while (end && !all[end - 1].replace(BOX, '').trim()) end--; // a short prompt leaves the rest of the screen empty
    const lines = all.slice(0, end);
    const text = (y) => lines[y].replace(BOX, '').trim();
    if (!end) return null;
    if (/^press enter to continue\W*$/i.test(text(end - 1))) {
      return { question: 'Read the screen, then carry on', nav: true, options: [{ n: 1, label: 'Continue', desc: '', selected: true }] };
    }
    // Gemini CLI, after the last of several questions.
    for (let y = end - 1, foot = ''; y >= Math.max(0, end - 40); y--) {
      const t = text(y);
      if (!/^review your answers:$/i.test(t)) { if (y > end - 6) foot = `${t} ${foot}`; continue; }
      if (!/\benter to submit\b/i.test(foot)) break;
      const said = [];
      for (let k = y + 1; k < end && !/^enter to submit\b/i.test(text(k)); k++) if (text(k) && !RULE.test(text(k))) said.push(text(k).replace(/\s+/g, ' '));
      return { question: said.join('\n').slice(0, 600), nav: true, options: [{ n: 1, label: 'Submit answers', desc: '', selected: true }] };
    }
    const unbox = (l) => l.replace(/[│┃|]/g, ' ').replace(/\s+$/, '');
    const SEL = /^(\s*)[❯›>]\s+(\S.*)$/;
    const labelAt = (l) => l.search(/[^❯›>✔✓\s]/); // the current choice may carry a tick
    let y = end - 1;
    let foot = false;
    for (let seen = 0; y >= Math.max(0, end - 8); y--) {
      const t = text(y);
      if (!t) continue;
      if (FOOT.test(t)) { foot = true; break; }
      if (++seen > 2) break;
    }
    if (!foot) {
      let at = -1;
      for (let k = end - 1, n = 0; k >= Math.max(0, end - 30); k--) {
        const l = unbox(lines[k]);
        if (/^\s*❯\s+\S/.test(l)) { if (at >= 0) return null; at = k; }
        if (at < 0 && (/^\s*[─━]{8,}\s*$/.test(l) || (l.trim() && ++n > 20))) return null; // an input box, or a long text
      }
      if (at < 0) return null;
      const c = labelAt(unbox(lines[at]));
      y = at;
      while (y < end && unbox(lines[y]).trim() && labelAt(unbox(lines[y])) === c) y++;
      if (y < end && unbox(lines[y]).trim()) return null;
    }
    const opts = []; // bottom-up
    let gap = 0, col = -1, sel = -1;
    for (y--; y >= Math.max(0, end - 40); y--) {
      const l = unbox(lines[y]);
      if (!l.trim()) { if (opts.length) break; if (foot && ++gap <= 2) continue; if (!foot) continue; return null; }
      const m = SEL.exec(l);
      const c = labelAt(l);
      if (m) {
        if (col >= 0 && c !== col) break;
        if (sel >= 0) return null; // two markers: not one menu
        col = c; sel = opts.length;
      } else {
        // (A preview or a hint between the options and the footer.)
        if (foot && !opts.length && preview(lines, y)) { y = preview(lines, y); gap = 0; continue; }
        if (col < 0) col = c;
        if (c !== col) break;
      }
      opts.push({ y, label: l.slice(c).trim(), selected: !!m });
    }
    if (opts.length < 2 || sel < 0 || opts.length > 9) return null;
    opts.reverse();
    // Prefer an actual question a little above ("Is this a project ... you
    // trust?") over the nearest text, which may be a link ("Security guide").
    let asked = '';
    for (let q = opts[0].y - 1; q >= Math.max(0, opts[0].y - 14) && !asked; q--) {
      const t = text(q);
      // The question may be followed by more on its line ("...one you
      // trust? (Like your own code, ...").
      const m = /([^.?!:]*\?)(?:\s|$)/.exec(t);
      if (m) asked = m[1].trim() || t;
    }
    if (!asked) asked = pickLine(lines, opts[0].y);
    if (!foot && !CHOOSE.test(asked)) return null;
    return {
      question: asked || menuQuestion(lines, opts[0].y),
      nav: true,
      options: opts.map((o, i) => ({ n: i + 1, label: o.label, desc: '', selected: o.selected })),
    };
  }
  // A block between two dashed lines (the theme picker's sample) that ends at
  // row y -> the row it starts at, or 0.
  function preview(lines, y) {
    const DASH = /^\s*[╌┄┈-]{8,}\s*$/;
    if (!DASH.test(lines[y])) return 0;
    for (let k = y - 1; k > Math.max(0, y - 14); k--) if (DASH.test(lines[k])) return k;
    return 0;
  }
  // "Choose the text style that looks best / with your terminal / To change
  // this later, run /theme": the sentence that asks, not all of it.
  function pickLine(lines, top, far = 8) {
    for (let q = top - 1; q >= Math.max(0, top - far); q--) {
      const t = lines[q].replace(BOX, '').trim();
      if (!/^(?:choose|select|pick)\b/i.test(t)) continue;
      const next = (lines[q + 1] || '').replace(BOX, '').trim();
      return /^[a-z]/.test(next) ? `${t} ${next}` : t;
    }
    return '';
  }

  // Is something open that is driven with keys (a list, a dialog), by the hints
  // it gives itself? For what can't be turned into buttons.
  const KEYS_RE = /[↑↓]\s*\/?\s*[↑↓]|\b(?:use )?arrow keys\b|\b(?:enter|return|space|tab)\b (?:to )?(?:select|confirm|choose|save|submit|continue|toggle|switch|open)\b|\besc\b (?:to )?(?:cancel|exit|close|back|go back|dismiss)\b/i;
  function wantsKeys(lines) {
    return lines.filter((l) => l.trim()).slice(-6).some((l) => KEYS_RE.test(l) && !/\besc\b (?:to )?(?:interrupt|cancel)\b.*\d+s|\(\d+s/.test(l));
  }
  // Does it ask for a line of text that is not a message? 'code': a sign-in
  // code, a key; 'answer': an open question; '': no.
  function wantsText(lines) {
    const t = lines.map((l) => l.replace(BOX, '').trim()).filter(Boolean).slice(-22);
    // ("What made you switch back?" -- an open question with a line to type on.)
    if (t.some((l) => /^[>❯]/.test(l)) && t.slice(-2).some((l) => /^(?:enter|⏎|↵) to (?:send|submit)\b/i.test(l))) return 'answer';
    return t.some((l) => /^paste\b.*\b(?:code|token|key)\b.*[>:]|\benter (?:your |the )?.{0,20}\b(?:api key|code|token)\b/i.test(l))
      && !parseMenu(lines) ? 'code' : '';
  }

  // The mode line under the input box. Older Claude Code versions end it with
  // "(shift+tab to cycle)"; current ones don't, so also take its leading glyph
  // ("⏵⏵ auto mode on", "⏸ plan mode on") or an "... on" mode name. Narrow
  // windows truncate the end of it ("esc to in…"), so never rely on the tail.
  const MODE_RE = /shift\+tab to cycle|^[\s│┃|]*(?:⏵⏵|⏸)\s|\b(?:mode|edits|permissions) on\b/i;
  // The spinner line while working: glyph, verb, ellipsis, then a timer or
  // "(esc to interrupt)" -- "✻ Levitating… (2s · ↓ 13 tokens)". Done lines
  // ("✻ Worked for 8s") have no ellipsis.
  const SPIN_RE = /^[^\w\s]\s+\S[^…]{0,60}…\s*\((?:\d|esc)/;

  // The "working" line, or ''. It is the spinner line just above the input
  // box; tips and hints may sit between them. Some layouts put
  // "esc to interrupt" on a line of its own, or only on the mode line
  // (full-screen Claude, possibly with no spinner in view: "Working…").
  function findWorking(lines) {
    // Claude leaves what it drew before behind when it moves between the full
    // screen and the terminal (/tui): only the last footer is its own, and
    // nothing down to the one before counts.
    let low = Math.max(0, lines.length - 30);
    let foot = lines.length - 1;
    while (foot >= low && !MODE_RE.test(lines[foot])) foot--;
    while (foot > low && MODE_RE.test(lines[foot - 1])) foot--; // (wrapped)
    for (let y = foot - 1; y >= low; y--) if (MODE_RE.test(lines[y])) low = y + 1;
    let onModeLine = false;
    for (let y = lines.length - 1; y >= low; y--) {
      const l = lines[y];
      if (MODE_RE.test(l)) { if (/esc to in/i.test(l)) onModeLine = true; continue; }
      if (/esc to interrupt/i.test(l)) return l.replace(BOX, '').trim();
    }
    for (let y = lines.length - 1; y >= Math.max(low, lines.length - 14); y--) {
      const t = lines[y].replace(BOX, '').trim();
      if (SPIN_RE.test(t) && !MODE_RE.test(t)) return t;
    }
    return onModeLine ? 'Working…' : '';
  }

  // The mode ("⏵⏵ auto mode on") from the mode line, or ''.
  function findMode(lines) {
    for (let y = lines.length - 1; y >= Math.max(0, lines.length - 8); y--) {
      if (MODE_RE.test(lines[y])) {
        return lines[y].replace(BOX, '').replace(/\s*\(shift\+tab to cycle\)/i, '').split(' · ')[0].trim();
      }
    }
    return '';
  }

  // --- the transcript ------------------------------------------------------
  class TranscriptView {
    // el: container. opts.onUser(text): a prompt arrived (reconciles the
    // optimistic copy the composer showed).
    constructor(el, opts = {}) {
      this.el = el;
      this.doc = el.ownerDocument;
      this.onUser = opts.onUser || null;
      this.reset();
    }

    reset() {
      this.el.textContent = '';
      this.turn = null;   // current assistant turn element
      this.tools = new Map(); // tool_use id -> details element
      this.seen = new Set();
      this.sid = '';
      this.offset = -1;
      this.cwd = '';      // the folder the agent is in, as far as is known
      this.near = null;   // what the tools of this turn touched
    }

    // Where the agent was when it wrote an element: on the element, for
    // file-links.js. The same turn's tool calls say which folders it was busy
    // in; those are shared by all of the turn, the latest first. A tool call has
    // its own ones besides: what it printed is named from there.
    _at(el, ev) {
      if (ev.cwd) this.cwd = ev.cwd;
      const near = this.near || (this.near = []);
      const own = (ev.near || []).map((n) => (/^(?:[\\/~]|[A-Za-z]:)/.test(n) || !this.cwd ? n : `${this.cwd}/${n}`));
      for (const p of own) {
        if (near.includes(p)) near.splice(near.indexOf(p), 1);
        near.unshift(p);
        near.length = Math.min(near.length, 16);
      }
      if (el) el.refPlace = { from: this.cwd, near, ...(own.length ? { own } : {}) };
    }

    _div(cls, parent) {
      const d = this.doc.createElement('div');
      d.className = cls;
      (parent || this.el).appendChild(d);
      return d;
    }

    _turn() {
      if (!this.turn) this.turn = this._div('cc-turn');
      return this.turn;
    }

    // Apply one /api/chat response. Returns true if anything was added.
    apply(resp) {
      if (!resp || !resp.available) return false;
      if (resp.reset || (this.sid && resp.sid !== this.sid)) this.reset();
      this.sid = resp.sid;
      this.offset = resp.offset;
      if (resp.cwd && !this.cwd) this.cwd = resp.cwd;
      if (resp.truncatedHead && !this.el.firstChild) {
        this._div('cc-note').textContent = 'Earlier messages are in the terminal history';
      }
      let added = false;
      for (const ev of resp.events || []) {
        if (ev.id && this.seen.has(ev.k + ev.id)) continue;
        if (ev.id) this.seen.add(ev.k + ev.id);
        if (this._event(ev)) added = true;
      }
      return added;
    }

    _event(ev) {
      switch (ev.k) {
        case 'user': {
          this.turn = null;
          this.near = null;
          const b = this._div('cc-user');
          b.textContent = ev.text;
          if (this.onUser) this.onUser(ev.text);
          return true;
        }
        case 'cmd':
        case 'note': {
          this.turn = null;
          this._div(ev.k === 'cmd' ? 'cc-cmd' : 'cc-note').textContent = ev.text;
          // A slash command the composer sent (/clear, /model): confirmed.
          if (ev.k === 'cmd' && this.onUser) this.onUser(ev.text);
          return true;
        }
        case 'text': {
          const t = this._div('cc-text', this._turn());
          t.innerHTML = renderMarkdown(ev.text);
          this._at(t, ev);
          return true;
        }
        case 'tool': {
          const d = this.doc.createElement('details');
          d.className = 'cc-tool cc-tool-pending';
          const s = this.doc.createElement('summary');
          // The file it read or changed is a link (#144); an edit's opens
          // its diff.
          const edit = /^(edit|multiedit|write|create|notebookedit|str_replace|apply_patch|replace|write_file|edit_file)/i.test(ev.name || '');
          const fileLink = ev.path ? `<a class="file-link" href="#" data-path="${esc(ev.path)}"${edit ? ' data-edit="1"' : ''}>${esc(ev.path)}</a>` : '';
          const sum = fileLink && (ev.summary || '') === ev.path ? fileLink
            : esc(ev.summary || '') + (fileLink ? ` ${fileLink}` : '');
          s.innerHTML = `<span class="cc-tool-state" aria-hidden="true"></span><span class="cc-tool-name">${esc(ev.name)}</span> <span class="cc-tool-sum">${sum}</span>`;
          d.appendChild(s);
          if (ev.detail) {
            const pre = this.doc.createElement('pre');
            pre.className = 'cc-tool-detail';
            pre.textContent = ev.detail;
            d.appendChild(pre);
          }
          this._at(d, ev);
          this._turn().appendChild(d);
          this.tools.set(ev.id, d);
          return true;
        }
        case 'result': {
          const d = this.tools.get(ev.for);
          if (!d) return false; // its call was before the loaded tail
          d.classList.remove('cc-tool-pending');
          d.classList.add(ev.error ? 'cc-tool-error' : 'cc-tool-ok');
          if (ev.text) {
            const pre = this.doc.createElement('pre');
            pre.className = 'cc-tool-result';
            pre.textContent = ev.text + (ev.truncated ? '\n…' : '');
            d.appendChild(pre);
          }
          return true;
        }
        case 'cwd':
          this._at(null, ev);
          return false;
        default:
          return false;
      }
    }
  }

  return { renderMarkdown, parseMenu, mergeMenu, ownRow: (label) => CUSTOM_RE.test(label || ''), wantsKeys, wantsText, findWorking, findMode, TranscriptView, esc };
});
