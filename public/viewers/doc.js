// Word documents (.docx), through docx-preview. Two ways to look at one: "Read"
// flows the text to the width of the screen, "Pages" shows it as printed.
import { openZip } from './ooxml.js';
import { readComments, headingStyles, styleClass, hasChanges, usualWidth } from './doc-parse.js';
import { withCharts } from './doc-charts.js';
import { factory, safeSheet, scrub, tableParts, layoutTabs, layoutLabels } from './doc-build.js';
import { el, ico, findBar, panel, openLink, pinchZoom, selectionIn } from './doc-ui.js';
import { domFind, domSnapshot } from './dom-tools.js';

let lib = null;
const load = () => lib || (lib = import('../vendor/docx-preview/docx-preview.mjs').catch((e) => { lib = null; throw e; }));

const COMMON = `
:host { all: initial; }
a[href] { cursor: pointer; } a[href]:not([class*="_"]) { text-decoration: underline; text-decoration-color: color-mix(in srgb, currentColor 40%, transparent); text-underline-offset: 2px; }
p[class*="docx-num-"]::before { display: inline-block; box-sizing: border-box; min-width: var(--dx-hang, 0); padding-right: 0.35em; text-indent: 0; }
ins { color: #1a6b2f; text-decoration: underline; } del { color: #b3261e; }
.dx-nopic { display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; padding: 6px 10px; font: 12px/1.3 sans-serif; color: #555; background: #f1f1f1; border: 1px dashed #aaa; text-align: center; overflow: hidden; }
::highlight(docx-comments) { background: rgba(255, 200, 0, 0.28); }
::highlight(doc-find) { background: rgba(255, 205, 0, 0.5); }
::highlight(doc-find-now) { background: #ff8a1f; color: #111; }
.docx-wrapper { background: none !important; }
:host([data-dark]) :is(img, svg image) { filter: invert(1) hue-rotate(180deg); }`;
const PAGES = `
.docx-wrapper { padding: 16px 24px 24px !important; width: max-content; min-width: 100%; box-sizing: border-box; }
/* Word's own paper, for files that name none (pandoc) */
section.docx { width: 612pt; min-height: 792pt; padding: 72pt; }
.docx-wrapper > section.docx { flex-shrink: 0; margin-bottom: 16px !important; box-shadow: 0 1px 6px rgba(0,0,0,.28) !important; }
:host([data-narrow]) .docx-wrapper { padding: 0 !important; } :host([data-narrow]) section.docx { margin-bottom: 10px !important; }`;
// Word's sizes, minus what only makes sense on paper: margins, columns, fixed
// widths, big indents.
const READ = `
.docx-wrapper { display: block !important; padding: 0 !important; }
.docx-wrapper > section.docx { display: block; width: auto !important; min-height: 0 !important; margin: 0 !important; padding: 20px 18px 24px !important; box-shadow: none !important; overflow: visible; font-size: 11.5pt; }
.docx-wrapper > section.docx + section.docx { border-top: 1px solid #ddd; }
section.docx > article { column-count: 1 !important; }
section.docx > :is(header, footer) { display: none; }
p { max-width: 100%; margin-right: 0 !important; overflow-wrap: break-word; }
span { overflow-wrap: anywhere; }
td span { overflow-wrap: break-word; }
img { max-width: 100%; height: auto !important; }
div:has(> img) { max-width: 100%; height: auto !important; position: static !important; float: none !important; }
svg { max-width: 100%; }
.dx-wide { overflow-x: auto; overscroll-behavior-x: contain; margin: 0 0 4px; }
.dx-wide > table { max-width: none; margin-left: 0 !important; }
:host { -webkit-text-size-adjust: 100%; }`;

export async function mount(body, ctx) {
  const [docx, buf] = await Promise.all([load(), ctx.bytes(), ctx.css('doc-ui.css'), ctx.css('doc.css')]);
  const zip = openZip(buf, 'Word document');
  const main = zip.has('word/document.xml') ? 'word/document.xml' : zip.names.find((n) => /^word\/document\d*\.xml$/.test(n));
  if (!main) throw new Error('This file has no Word document in it');
  if (zip.size(main) > 40 * 1024 * 1024) throw new Error('This document is too long to lay out on this device. Use Download.');
  let source = zip;
  try { source = withCharts(zip); } catch (e) { console.warn('docx', e); }
  const st = ctx.state || {};
  const changes = hasChanges(zip.text(main) || '');
  const quiet = (f) => { try { return f(); } catch (e) { console.warn('docx', e); return null; } };
  const comments = (zip.has('word/comments.xml') && quiet(() => readComments(zip.xml('word/comments.xml')))) || [];
  const heads = quiet(() => headingStyles(zip.xml('word/styles.xml'))) || new Map();
  const headClass = new Map([...heads].map(([id, l]) => [styleClass(id), l]));

  const root = el('div', 'du-root'), stage = el('div', 'du-stage'), scroll = el('div', 'du-scroll dx-scroll'), sizer = el('div', 'dx-sizer');
  scroll.tabIndex = 0;
  scroll.append(sizer); stage.append(scroll); root.append(stage); body.append(root);
  let read = st.read !== undefined ? st.read : scroll.clientWidth < 700;
  let dark = !!st.dark, showChanges = !!st.changes, zoom = st.zoom || 1;
  let host = null, shadow = null, wrap = null, sections = [], outline = [], marks = new Map(), sheets = [], finder = null, dead = false, widths = [], fit = 1, seq = 0;

  const freeBlobs = () => { if (shadow) for (const e of shadow.querySelectorAll('img, image')) { const u = e.src || e.getAttribute('href') || ''; if (typeof u === 'string' && u.startsWith('blob:')) URL.revokeObjectURL(u); } };

  function picture(img) {
    img.decoding = 'async';
    img.addEventListener('error', () => { // EMF, WMF and TIFF are common in Word and unknown to browsers
      const s = el('span', 'dx-nopic', 'Picture in a format browsers can\u2019t show');
      s.style.cssText = img.style.cssText;
      s.style.display = 'inline-flex';
      img.replaceWith(s);
    });
  }

  async function build() {
    const my = ++seq;
    ctx.status(read ? 'Laying out' : 'Laying out the pages');
    await new Promise((r) => setTimeout(r, 20)); // let that show: the layout blocks
    const f = factory({ onPicture: picture });
    let tabs = null;
    const opt = {
      className: 'docx', inWrapper: true, ignoreFonts: true, renderAltChunks: false, trimXmlDeclaration: true,
      breakPages: !read, ignoreWidth: read, ignoreHeight: read, renderHeaders: !read, renderFooters: !read,
      ignoreLastRenderedPageBreak: false, renderChanges: showChanges, renderComments: comments.length > 0,
      experimental: !read, whenAttached: (...a) => { tabs = a; }, h: f.h,
    };
    // Parsed again each time: the library cuts its own tree up at page breaks.
    const nodes = await docx.renderDocument(await docx.parseAsync(source, opt), opt);
    if (dead || my !== seq) return;
    freeBlobs();
    const next = el('div', 'dx-host');
    const sh = next.attachShadow({ mode: 'open' });
    const own = new CSSStyleSheet();
    own.replaceSync(COMMON + (read ? READ : PAGES));
    sheets = [safeSheet(f.css), own];
    sh.adoptedStyleSheets = sheets;
    const holder = document.createDocumentFragment();
    for (const n of nodes) if (n.nodeType === 1) holder.append(n);
    scrub(holder);
    // Room for the pictures before they are decoded, or the text jumps and a
    // reload comes back to the wrong place.
    if (read) for (const i of holder.querySelectorAll('img')) { const w = parseFloat(i.style.width), h = parseFloat(i.style.height); if (w > 0 && h > 0) i.style.aspectRatio = `${w} / ${h}`; }
    holder.querySelectorAll('table').forEach(tableParts);
    if (read) for (const t of holder.querySelectorAll('table')) if (!t.parentElement.closest('table')) { const w = el('div', 'dx-wide'); t.replaceWith(w); w.append(t); }
    sh.append(holder);
    if (host) host.remove();
    host = next; shadow = sh;
    wrap = sh.querySelector('.docx-wrapper');
    marks = f.marks;
    sections = [...sh.querySelectorAll('section.docx')];
    for (const e of sh.querySelectorAll('.docx-page-count')) e.textContent = String(sections.length);
    root.classList.toggle('dx-read', read);
    setDark();
    host.toggleAttribute('data-narrow', scroll.clientWidth < 700);
    sizer.append(host);
    quiet(() => layoutLabels(sh));
    if (tabs) quiet(() => layoutTabs(...tabs));
    if (comments.length && typeof Highlight !== 'undefined' && window.CSS && CSS.highlights) { // ranges made earlier don't survive the move into the page
      const hl = new Highlight();
      for (const [id, a] of marks) { const b = f.ends.get(id); if (b && b.isConnected && a.isConnected) { const r = document.createRange(); r.setStartAfter(a); r.setEndBefore(b); hl.add(r); } }
      CSS.highlights.set('docx-comments', hl);
    }
    outline = [];
    for (const p of sh.querySelectorAll('p')) for (const c of p.classList) if (headClass.has(c)) { const t = p.textContent.replace(/\s+/g, ' ').trim(); if (t) outline.push({ el: p, text: t.slice(0, 200), depth: headClass.get(c) }); break; }
    if (finder) finder.clear();
    finder = domFind(sh, scroll);
    widths = sections.map((s) => s.offsetWidth);
    host.addEventListener('click', (e) => {
      const a = e.composedPath().find((n) => n.localName === 'a');
      if (!a) return;
      e.preventDefault();
      const l = f.links.get(a);
      if (!l) { if (a.title) ctx.toast(a.title); return; }
      if (l.href) { openLink(l.href, ctx); return; }
      const to = sh.getElementById(`doc-${l.to}`);
      if (to) reveal(to); else ctx.toast('That place is not in this document');
    });
    layout();
    status();
  }

  function layout() {
    if (!host) return;
    if (read) { host.style.cssText = zoom === 1 ? '' : `zoom: ${zoom}`; sizer.style.cssText = ''; return; }
    host.style.transform = '';
    const w = scroll.clientWidth;
    let pageW = Math.max(100, ...widths);
    // On a phone the usual page fills the screen, and a sideways one in between is
    // made smaller, instead of making all the text small for its sake.
    if (w < 700 && widths.length) pageW = Math.max(100, usualWidth(widths));
    sections.forEach((s, i) => { s.style.zoom = w < 700 && widths[i] > pageW ? String(pageW / widths[i]) : ''; });
    fit = w < 700 ? w / pageW : Math.min((w - 48) / pageW, 1.3);
    const s = fit * zoom, need = w < 700 ? pageW : pageW + 48;
    wrap.style.minWidth = '0'; wrap.style.width = `${need}px`;
    const W = Math.max(w, need * s);
    host.style.width = `${need}px`;
    host.style.transform = `translateX(${(W - need * s) / 2}px) scale(${s})`;
    sizer.style.width = `${W}px`; sizer.style.height = `${wrap.offsetHeight * s}px`;
  }
  // The same words stay under the fingers (or at the top) through a relayout.
  function anchorAt(y) {
    const top = scroll.getBoundingClientRect().top + y;
    let lo = null;
    for (const p of shadow.querySelectorAll('p')) { const r = p.getBoundingClientRect(); if (!r.height) continue; if (r.bottom >= top) { lo = p; break; } }
    return lo && { p: lo, part: (top - lo.getBoundingClientRect().top) / (lo.getBoundingClientRect().height || 1) };
  }
  function setZoom(z, x = scroll.clientWidth / 2, y = 0) {
    z = Math.max(read ? 0.7 : 1, Math.min(read ? 3 : 8, z));
    if (Math.abs(z - 1) < 0.03) z = 1;
    const a = anchorAt(y), fx = (scroll.scrollLeft + x) / Math.max(1, sizer.offsetWidth);
    zoom = z;
    layout();
    if (a) { const r = a.p.getBoundingClientRect(); scroll.scrollTop += r.top + r.height * a.part - scroll.getBoundingClientRect().top - y; }
    if (!read) scroll.scrollLeft = fx * sizer.offsetWidth - x;
    status();
  }
  pinchZoom(scroll, {
    signal: ctx.signal,
    apply(k, x, y) { const ox = scroll.scrollLeft + x, oy = scroll.scrollTop + y; sizer.style.transformOrigin = `${ox}px ${oy}px`; sizer.style.transform = `scale(${Math.max(0.5, Math.min(6, k))})`; },
    commit(k, x, y) { sizer.style.transform = ''; setZoom(zoom * k, x, y); },
    onDouble(x, y) { if (!read) setZoom(zoom > 1.05 ? 1 : 2.2, x, y); },
  });
  const reveal = (n) => { const r = n.getBoundingClientRect(), s = scroll.getBoundingClientRect(); scroll.scrollTop += r.top - s.top - 14; if (!read && zoom > 1) scroll.scrollLeft += r.left - s.left - 14; };
  function setDark() { root.classList.toggle('dx-dark', dark); if (host) host.toggleAttribute('data-dark', dark); }
  const pageNow = () => { const m = scroll.getBoundingClientRect().top + scroll.clientHeight * 0.4; let i = 0; while (i + 1 < sections.length && sections[i + 1].getBoundingClientRect().top <= m) i++; return i; };
  function status() {
    if (read) ctx.status(zoom === 1 ? '' : `Text ${Math.round(zoom * 100)}%`);
    else ctx.status(`Page ${pageNow() + 1} of ${sections.length}`);
  }
  let raf = 0;
  scroll.addEventListener('scroll', () => { if (!raf && !read) raf = requestAnimationFrame(() => { raf = 0; if (!dead) status(); }); }, { passive: true, signal: ctx.signal });
  let lastW = scroll.clientWidth;
  const ro = new ResizeObserver(() => { if (scroll.clientWidth !== lastW && host) { lastW = scroll.clientWidth; host.toggleAttribute('data-narrow', lastW < 700); setZoom(zoom); } });
  ro.observe(scroll);

  // --- Tools -------------------------------------------------------------------
  const tools = {};
  async function rebuild(change) {
    const a = scroll.scrollTop > 4 ? anchorAt(0) : null, q = a && a.p.textContent, list = a ? [...shadow.querySelectorAll('p')].filter((p) => p.textContent === q) : [];
    const nth = a ? list.indexOf(a.p) : -1;
    change();
    try { await build(); } catch (e) { ctx.toast(`Can't lay this out: ${e.message}`); return; }
    if (q) { const p = [...shadow.querySelectorAll('p')].filter((x) => x.textContent === q)[Math.max(0, nth)]; if (p) reveal(p); } else scroll.scrollTop = 0;
    if (!tocPanel.el.hidden) fillToc();
  }
  tools.read = ctx.button({ label: 'Read', title: 'Text flowed to the screen', pressed: read, onClick: () => { if (!read) rebuild(() => { read = true; zoom = 1; mode(); }); } });
  tools.page = ctx.button({ label: 'Pages', title: 'Pages as printed', pressed: !read, onClick: () => { if (read) rebuild(() => { read = false; zoom = 1; mode(); }); } });
  const mode = () => { tools.read.setAttribute('aria-pressed', String(read)); tools.page.setAttribute('aria-pressed', String(!read)); };
  const tocPanel = panel('Contents', () => tools.toc && tools.toc.setAttribute('aria-pressed', 'false'));
  const notePanel = panel('Comments', () => tools.notes && tools.notes.setAttribute('aria-pressed', 'false'));
  stage.append(tocPanel.el, notePanel.el);
  const narrow = () => stage.clientWidth < 700;
  function fillToc() {
    const min = Math.min(...outline.map((o) => o.depth));
    tocPanel.body.replaceChildren(...outline.map((o) => {
      const b = el('button', 'du-item', o.text);
      b.type = 'button'; b.style.paddingLeft = `${16 + (o.depth - min) * 14}px`;
      b.onclick = () => { if (narrow()) { tocPanel.el.hidden = true; tools.toc.setAttribute('aria-pressed', 'false'); } reveal(o.el); };
      return b;
    }));
  }
  function toggle(p, b, other, ob) { p.el.hidden = !p.el.hidden; b.setAttribute('aria-pressed', String(!p.el.hidden)); if (!p.el.hidden && other) { other.el.hidden = true; if (ob) ob.setAttribute('aria-pressed', 'false'); } }

  try { await build(); } catch (e) { dead = true; ro.disconnect(); root.remove(); if (ctx.signal.aborted) return { dispose() {} }; console.warn('docx', e); throw /^This Word document/.test(e.message) ? e : new Error(/contains the following errors/.test(e.message) ? 'This document is damaged or nested too deeply to lay out. Use Download.' : `This document can't be laid out (${String(e.message || e).slice(0, 140)})`); }

  if (outline.length > 1) tools.toc = ctx.button({ label: 'Contents', pressed: false, onClick: () => { fillToc(); toggle(tocPanel, tools.toc, notePanel, tools.notes); } });
  if (comments.length) {
    for (const c of comments) {
      const b = el('button', 'dx-comment'); b.type = 'button';
      b.append(el('b', '', c.author), el('time', '', c.date), el('p', '', c.text));
      b.onclick = () => { const m = marks.get(c.id); if (!m) { ctx.toast('This comment has no place in the text'); return; } if (narrow()) { notePanel.el.hidden = true; tools.notes.setAttribute('aria-pressed', 'false'); } reveal(m); };
      notePanel.body.append(b);
    }
    tools.notes = ctx.button({ label: `Comments ${comments.length}`, pressed: false, onClick: () => toggle(notePanel, tools.notes, tocPanel, tools.toc) });
  }
  if (changes) tools.ch = ctx.button({ label: 'Changes', title: 'Show tracked changes', pressed: showChanges, onClick: (b) => rebuild(() => { showChanges = !showChanges; b.setAttribute('aria-pressed', String(showChanges)); }) });
  const find = findBar({ signal: ctx.signal, placeholder: 'Find in document', run: (q) => finder.run(q), show: (i) => finder.show(i), onClose: () => scroll.focus({ preventScroll: true }) });
  root.prepend(find.el);
  ctx.button({ label: 'Find', onClick: () => (find.isOpen() ? find.close() : find.open()) });
  ctx.button({ label: 'Dark pages', pressed: dark, onClick: (b) => { dark = !dark; b.setAttribute('aria-pressed', String(dark)); setDark(); } });
  root.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'f') { e.preventDefault(); find.open(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === '+' || e.key === '=') setZoom(zoom * 1.2); else if (e.key === '-') setZoom(zoom / 1.2); else if (e.key === '0') setZoom(1); else return;
    e.preventDefault();
  }, { signal: ctx.signal });
  if (st.top) { scroll.scrollTop = st.top; scroll.scrollLeft = st.left || 0; status(); }
  scroll.focus({ preventScroll: true });

  const section = () => { const t = scroll.getBoundingClientRect().top + 60; let cur = null; for (const o of outline) { if (o.el.getBoundingClientRect().top <= t) cur = o; else break; } return cur; };
  return {
    dispose() { dead = true; ro.disconnect(); if (raf) cancelAnimationFrame(raf); if (finder) finder.clear(); if (window.CSS && CSS.highlights) CSS.highlights.delete('docx-comments'); freeBlobs(); root.remove(); },
    state: () => ({ read, dark, zoom, changes: showChanges, top: scroll.scrollTop, left: scroll.scrollLeft }),
    snapshot: () => domSnapshot(scroll, { css: sheets.map((s) => [...s.cssRules].map((r) => r.cssText.replace(/:host\(\[data-(dark|narrow)\]\)/g, '.dx-host[data-$1]')).filter((t) => !t.startsWith(':host')).join('\n')).join('\n') }),
    context() {
      const s = section(), sel = selectionIn(host) || shadowSel();
      return `${read ? '' : `page ${pageNow() + 1} of ${sections.length}`}${s ? `${read ? '' : ', '}section "${s.text.slice(0, 80)}"` : read ? 'the start of the document' : ''}${sel}`;
    },
  };
  function shadowSel() { const s = shadow.getSelection && shadow.getSelection(), t = s && !s.isCollapsed ? s.toString().replace(/\s+/g, ' ').trim() : ''; return t ? `, selected text: "${t.slice(0, 200)}"` : ''; }
}
