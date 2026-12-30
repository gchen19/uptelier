// Markdown files, formatted.
import { createProse } from './prose.js';
import { highlight, loadStyles } from './highlight.js';
import { el, findBar, panel, selectionIn } from './doc-ui.js';
import { domFind, domSnapshot, scrollTables, tableScroll } from './dom-tools.js';

const MAX = 4 * 1024 * 1024;

export async function mount(body, ctx) {
  const [text] = await Promise.all([ctx.text(), ctx.css('doc-ui.css'), ctx.css('prose.css'), ctx.css('markdown.css'), loadStyles()]);
  if (text.length > MAX) throw Object.assign(new Error('This file is too long to format; showing the text'), { useSource: true });
  const st = ctx.state || {};
  const prose = createProse(ctx);
  let made;
  const slow = setTimeout(() => ctx.status('Formatting'), 300);
  try { made = await prose.document(text); } catch (e) {
    prose.dispose();
    if (e.name !== 'AbortError') e.useSource = true; // the text itself is always readable
    throw e;
  } finally { clearTimeout(slow); if (!ctx.signal.aborted) ctx.status(''); }
  const { node, outline, front } = made;

  const root = el('div', 'du-root'), stage = el('div', 'du-stage'), scroll = el('div', 'du-scroll md-scroll');
  scroll.tabIndex = 0;
  const page = el('article', 'pr md-page');
  if (front) { const d = el('details', 'md-front'); const p = el('pre'), c = el('code'); c.append(highlight(front, 'yaml')); p.append(c); d.append(el('summary', '', 'Document properties'), p); page.append(d); }
  page.append(node);
  if (!page.childNodes.length) page.append(el('p', '', 'This file is empty.'));
  scroll.append(page); stage.append(scroll); root.append(stage); body.append(root);

  const byId = (id) => { const e = page.querySelector(`#${CSS.escape(`doc-${id}`)}`) || page.querySelector(`#${CSS.escape(`doc-${id.toLowerCase()}`)}`); return e; };
  const goTo = (id) => { const e = byId(id); if (!e) { ctx.toast('No such section'); return; } const d = e.closest('details:not([open])'); if (d) d.open = true; scroll.scrollTop += e.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12; };
  prose.follow(page, goTo);

  const finder = domFind(page, scroll);
  const find = findBar({ signal: ctx.signal, placeholder: 'Find in document', run: (q) => finder.run(q), show: (i) => finder.show(i), onClose: () => scroll.focus({ preventScroll: true }) });
  root.prepend(find.el);
  const heads = outline.map((o) => ({ ...o, el: byId(o.id) })).filter((o) => o.el);
  if (outline.length > 1) {
    const p = panel('Contents', () => { root.classList.remove('md-with-toc'); b.setAttribute('aria-pressed', 'false'); });
    stage.append(p.el);
    const min = Math.min(...outline.map((o) => o.depth));
    for (const o of outline) {
      const i = el('button', 'du-item', o.text || 'Untitled');
      i.type = 'button';
      i.style.paddingLeft = `${16 + (o.depth - min) * 14}px`;
      if (o.depth === min) i.style.fontWeight = '600';
      i.onclick = () => { goTo(o.id); if (stage.clientWidth < 700) { p.el.hidden = true; b.setAttribute('aria-pressed', 'false'); } };
      p.body.append(i);
    }
    const b = ctx.button({ label: 'Contents', pressed: !!st.toc, onClick: () => { p.el.hidden = !p.el.hidden; b.setAttribute('aria-pressed', String(!p.el.hidden)); root.classList.toggle('md-with-toc', !p.el.hidden); } });
    if (st.toc) { p.el.hidden = false; root.classList.add('md-with-toc'); }
  }
  ctx.button({ label: 'Find', onClick: () => (find.isOpen() ? find.close() : find.open()) });
  root.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'f') { e.preventDefault(); find.open(); } }, { signal: ctx.signal });

  // The heading being read, kept through a rewrite: text above it may have grown.
  const at = () => { const t = scroll.getBoundingClientRect().top + 40; let cur = null; for (const h of heads) { if (h.el.getBoundingClientRect().top <= t) cur = h; else break; } return cur; };
  if (st.top) {
    const h = st.head && byId(st.head);
    const put = () => { scroll.scrollTop = h ? h.offsetTop + st.off : st.top; };
    put(); requestAnimationFrame(put);
  }
  scrollTables(page, st.tables);
  scroll.focus({ preventScroll: true });
  return {
    dispose() { finder.clear(); prose.dispose(); root.remove(); },
    state() { const h = at(); return { tables: tableScroll(page), top: scroll.scrollTop, head: h ? h.id : null, off: h ? scroll.scrollTop - h.el.offsetTop : 0, toc: root.classList.contains('md-with-toc') }; },
    snapshot: () => domSnapshot(scroll),
    context() { const h = at(); return `${h ? `section "${h.text.slice(0, 80)}"` : 'the start of the document'}${selectionIn(page)}`; },
  };
}
