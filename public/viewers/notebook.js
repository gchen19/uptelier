// Jupyter notebooks, read-only. Nothing in the file runs: code is text, HTML
// outputs are sanitised, pictures go through <img>.
import { createProse } from './prose.js';
import { parseNotebook } from './notebook-parse.js';
import { parseAnsi } from './ansi.js';
import { highlight, loadStyles } from './highlight.js';
import { el, findBar, panel, selectionIn } from './doc-ui.js';
import { domFind, domSnapshot, scrollTables, tableScroll } from './dom-tools.js';

const LINES = 60; // of terminal output before it is folded

export async function mount(body, ctx) {
  if (ctx.size > 120 * 1024 * 1024) throw new Error('This notebook is too large to show on this device (over 120 MB)');
  const [text] = await Promise.all([ctx.text(), ctx.css('doc-ui.css'), ctx.css('prose.css'), ctx.css('notebook.css'), loadStyles()]);
  const nb = parseNotebook(text);
  const st = ctx.state || {};
  const prose = createProse(ctx);
  const root = el('div', 'du-root'), stage = el('div', 'du-stage'), scroll = el('div', 'du-scroll md-scroll');
  scroll.tabIndex = 0;
  const page = el('div', 'nb-page pr');
  scroll.append(page); stage.append(scroll); root.append(stage); body.append(root);
  const outline = [], errors = [];

  const colour = (c) => (typeof c === 'number' ? (c === 15 ? 'var(--text)' : `var(--a${c % 8})`) : c === 'fg' ? 'var(--text)' : c === 'bg' ? 'var(--bg)' : `color-mix(in srgb, ${c} 65%, var(--text))`); // chosen for some other background
  function terminal(raw, err) {
    const pre = el('pre', `nb-term${err ? ' nb-err' : ''}`);
    for (const r of parseAnsi(raw.replace(/\n$/, ''))) {
      if (r.fg == null && r.bg == null && !r.bold && !r.dim && !r.italic && !r.underline) { pre.append(r.text); continue; }
      const s = el('span', '', r.text);
      // IPython marks the failing code grey on yellow, made for its own theme.
      if (r.fg != null) s.style.color = r.bg != null && typeof r.fg === 'string' && r.fg[0] === '#' ? 'var(--text)' : colour(r.fg);
      if (r.bg != null) { s.style.backgroundColor = typeof r.bg === 'number' ? `color-mix(in srgb, var(--a${r.bg % 8}) 30%, transparent)` : r.bg === 'fg' ? 'var(--text)' : `color-mix(in srgb, ${colour(r.bg)} 40%, transparent)`; }
      if (r.bold) s.style.fontWeight = '700';
      if (r.dim) s.style.opacity = '0.7';
      if (r.italic) s.style.fontStyle = 'italic';
      if (r.underline) s.style.textDecoration = 'underline';
      pre.append(s);
    }
    return pre;
  }
  function output(o) {
    const box = el('div', 'nb-out');
    if (o.kind === 'text' || o.kind === 'error') {
      const pre = terminal(o.text || `${o.name}: ${o.value}`, o.err || o.kind === 'error');
      if (o.more) pre.append(`\n… ${o.more.toLocaleString()} more characters`);
      box.append(pre);
      if (pre.textContent.split('\n').length > LINES) {
        box.classList.add('nb-clip');
        const b = el('button', 'nb-more', 'Show all of this output');
        b.type = 'button';
        b.onclick = () => { box.classList.remove('nb-clip'); b.remove(); };
        const w = el('div'); w.append(box, b);
        return w;
      }
    } else if (o.kind === 'image') {
      const im = el('img');
      im.alt = 'Output picture'; im.decoding = 'async';
      const svg = o.type === 'image/svg+xml';
      im.src = svg ? prose.blobUrl(o.data, o.type) : `data:${o.type};base64,${o.data}`;
      const size = o.size && Number(o.size.width);
      if (size > 0) im.width = size;
      const w = el('span', 'nb-plot'); w.append(im); box.append(w);
      im.onerror = () => box.replaceChildren(el('div', 'nb-note', 'This picture is damaged'));
    } else if (o.kind === 'html') box.append(prose.html(o.text));
    else if (o.kind === 'markdown') box.append(prose.markdown(o.text).node);
    else if (o.kind === 'latex') { const t = o.text.trim(); box.append(prose.markdown(/^\$|^\\begin/.test(t) ? (t.startsWith('$') && !t.startsWith('$$') ? `$${t}$` : t.startsWith('$$') ? t : `$$\n${t}\n$$`) : t).node); } else if (o.kind === 'json') { const p = el('pre'), c = el('code'); c.append(highlight(o.text, 'json')); p.append(c); box.append(p); } else box.append(el('div', 'nb-note', o.text));
    return box;
  }

  const cells = [];
  function build(c, i) {
    const n = el('section', 'nb-cell');
    n.dataset.i = i;
    if (c.type === 'markdown') {
      const src = c.attachments ? inlineAttachments(c) : c.source;
      const r = prose.markdown(src);
      const t = el('div', 'nb-text');
      t.append(r.node); n.append(t);
      for (const o of r.outline) outline.push({ ...o, cell: i });
    } else {
      const count = c.count != null ? c.count : ' ';
      const show = c.source.trim() || !c.outputs.length;
      if (show) {
        const g = el('div', 'nb-in'), l = el('div', 'nb-label', c.type === 'code' ? `In [${count}]` : 'Text'), s = el('div', 'nb-src');
        const fill = () => { const h = prose.html(`<pre data-lang="${c.type === 'code' ? nb.language.replace(/[^\w+#-]/g, '') : ''}"><code></code></pre>`); const code = h.querySelector('code'); const p = h.querySelector('pre'); code.replaceChildren(c.type === 'code' ? highlight(c.source, magic(c.source) || nb.language) : c.source); s.replaceChildren(h); const b = s.querySelector('.pr-copy'); b.hidden = !c.source.trim(); b.onclick = () => copy(c.source, p); };
        if (c.hideSource) { const b = el('button', 'nb-more', 'Show the code'); b.type = 'button'; b.onclick = fill; s.append(b); } else fill();
        g.append(l, s); n.append(g);
      }
      if (c.outputs.length) {
        const g = el('div', 'nb-res'), bad = c.outputs.find((o) => o.kind === 'error');
        const l = el('div', 'nb-label');
        l.append(el('span', bad ? 'nb-bad' : '', bad ? 'Error' : c.outputs.some((o) => o.result) ? `Out [${count}]` : ''));
        if (bad) errors.push(i);
        const outs = el('div', 'nb-outs');
        const fill = () => outs.replaceChildren(...c.outputs.map(output));
        if (c.hideOutput) { const b = el('button', 'nb-more', 'Show the output'); b.type = 'button'; b.onclick = fill; outs.append(b); } else fill();
        g.append(l, outs); n.append(g);
      }
    }
    cells.push(n);
    return n;
  }
  const magic = (s) => { const m = /^%%(bash|sh|javascript|js|html|sql|latex|markdown|perl|cpp|writefile)\b/.exec(s); return m ? m[1] : null; };
  const copy = async (t, node) => { try { await navigator.clipboard.writeText(t); ctx.toast('Copied'); } catch (_) { getSelection().selectAllChildren(node); ctx.toast('Selected: copy it with the browser'); } };
  function inlineAttachments(c) {
    return c.source.replace(/attachment:([^)\s"']+)/g, (all, name) => {
      let a; try { a = c.attachments[decodeURIComponent(name)]; } catch (_) { return all; }
      const t = a && Object.keys(a).find((k) => /^image\/[\w+.-]+$/.test(k));
      return t && typeof a[t] === 'string' ? `data:${t};base64,${a[t].replace(/[^\w+/=]/g, '')}` : all;
    });
  }

  // A long notebook is built in slices, so the first screen is there at once.
  let t0 = performance.now();
  for (let i = 0; i < nb.cells.length; i++) {
    page.append(build(nb.cells[i], i));
    if (performance.now() - t0 > 40) { await new Promise((r) => setTimeout(r)); if (ctx.signal.aborted) { prose.dispose(); return { dispose() {} }; } t0 = performance.now(); }
  }
  if (!nb.cells.length) page.append(el('p', 'nb-note', 'This notebook has no cells.'));

  const top = (n) => n.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
  const goCell = (i) => { const n = cells[i]; if (!n) return; for (let k = 0; k < 3; k++) scroll.scrollTop = top(n) - 10; }; // sizes settle as cells render
  const goTo = (id) => { const e = page.querySelector(`#${CSS.escape(`doc-${id}`)}`); if (!e) { ctx.toast('No such section'); return; } for (let k = 0; k < 3; k++) scroll.scrollTop = top(e) - 12; };
  prose.follow(page, goTo);
  const finder = domFind(page, scroll);
  const find = findBar({ signal: ctx.signal, placeholder: 'Find in notebook', run: (q) => finder.run(q), show: (i) => finder.show(i), onClose: () => scroll.focus({ preventScroll: true }) });
  root.prepend(find.el);
  if (outline.length > 1) {
    const p = panel('Contents', () => b.setAttribute('aria-pressed', 'false'));
    stage.append(p.el);
    const min = Math.min(...outline.map((o) => o.depth));
    for (const o of outline) { const i = el('button', 'du-item', o.text || 'Untitled'); i.type = 'button'; i.style.paddingLeft = `${16 + (o.depth - min) * 14}px`; i.onclick = () => { goCell(o.cell); goTo(o.id); if (stage.clientWidth < 700) { p.el.hidden = true; b.setAttribute('aria-pressed', 'false'); } }; p.body.append(i); }
    const b = ctx.button({ label: 'Contents', pressed: !!st.toc, onClick: () => { p.el.hidden = !p.el.hidden; b.setAttribute('aria-pressed', String(!p.el.hidden)); } });
    if (st.toc) p.el.hidden = false;
    root._toc = p.el;
  }
  ctx.button({ label: 'Find', onClick: () => (find.isOpen() ? find.close() : find.open()) });
  if (errors.length) { let k = -1; ctx.button({ label: errors.length > 1 ? `${errors.length} errors` : 'Error', title: 'Go to the next error', onClick: () => { k = (k + 1) % errors.length; goCell(errors[k]); } }); }
  root.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'f') { e.preventDefault(); find.open(); } }, { signal: ctx.signal });
  ctx.status(`${nb.kernel} · ${nb.cells.length} cell${nb.cells.length === 1 ? '' : 's'}`);

  const current = () => { const t = scroll.getBoundingClientRect().top + 30; let lo = 0, hi = cells.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cells[m].getBoundingClientRect().top <= t) lo = m; else hi = m - 1; } return lo; };
  if (st.top && cells.length) {
    const i = Math.min(st.cell || 0, cells.length - 1);
    const put = () => { scroll.scrollTop = top(cells[i]) + (st.off || 0); };
    put(); requestAnimationFrame(() => { put(); requestAnimationFrame(put); });
  }
  scrollTables(page, st.tables);
  scroll.focus({ preventScroll: true });
  return {
    dispose() { finder.clear(); prose.dispose(); root.remove(); },
    state() { if (!cells.length) return {}; const i = current(); return { tables: tableScroll(page), top: scroll.scrollTop, cell: i, off: scroll.scrollTop - top(cells[i]), toc: !!root._toc && !root._toc.hidden }; },
    snapshot: () => domSnapshot(scroll),
    context() {
      if (!cells.length) return 'an empty notebook';
      const i = current(), c = nb.cells[i];
      return `cell ${i + 1} of ${cells.length}${c.count != null ? `, In [${c.count}]` : ''} (${c.type}: "${c.source.trim().split('\n')[0].slice(0, 80)}")${selectionIn(page)}`;
    },
  };
}
