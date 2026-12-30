// For viewers that show a document as page elements: finding text in it, and
// taking a picture of what is on screen.

// Left and right edge of what a sideways scroller shows of the row that `node`
// is in: the held first column of a wide table (table-fit.js) covers the rest.
function uncovered(box, node) {
  const { left, right } = box.getBoundingClientRect();
  const cell = node.closest('.tf-pin :is(th, td)');
  if (!cell || !cell.previousElementSibling || cell.closest('.pr-table') !== box) return [left, right];
  const held = cell.parentElement.cells[0].getBoundingClientRect();
  return getComputedStyle(cell).direction === 'rtl' ? [left, Math.min(right, held.left)] : [Math.max(left, held.right), right];
}

// How far the tables of a document are scrolled sideways, to keep it when the
// document is drawn again: [which table, how far]. A table goes by its heading
// row, as there may be more or fewer tables before it then.
function named(root) {
  const seen = new Map();
  return [...root.querySelectorAll('.pr-table')].map((t) => {
    const row = t.querySelector('tr'), head = row ? row.textContent : '', n = (seen.get(head) || 0) + 1;
    seen.set(head, n);
    return [`${n} ${head}`, t];
  });
}
export const tableScroll = (root) => named(root).filter(([, t]) => t.scrollLeft).map(([name, t]) => [name, t.scrollLeft]);
export function scrollTables(root, list) {
  if (!list || !list.length) return;
  const was = new Map(list);
  for (const [name, t] of named(root)) if (was.has(name)) t.scrollLeft = was.get(name);
}

// Text search over an element, with matches drawn by the CSS highlight API (or
// a box around the current one where that is missing: Safari before 17.2).
export function domFind(root, scroller) {
  let ranges = [];
  let box = null;
  const css = typeof Highlight !== 'undefined' && window.CSS && CSS.highlights;
  function clear() { ranges = []; if (css) { CSS.highlights.delete('doc-find'); CSS.highlights.delete('doc-find-now'); } if (box) { box.remove(); box = null; } }
  return {
    run(q) {
      clear();
      if (!q) return 0;
      const nodes = [];
      let text = '';
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement.closest('.katex-mathml, style, [hidden]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
      while (w.nextNode()) { nodes.push([text.length, w.currentNode]); text += w.currentNode.data; }
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'giu'); // not toLowerCase(): it changes the length of some letters
      let k = 0;
      const locate = (pos, end) => { while (k + 1 < nodes.length && nodes[k + 1][0] <= (end ? pos - 1 : pos)) k++; return [nodes[k][1], pos - nodes[k][0]]; };
      for (let m; (m = re.exec(text)) && ranges.length < 5000;) {
        if (!m[0]) { re.lastIndex++; continue; }
        const r = document.createRange();
        const a = locate(m.index), b = locate(m.index + m[0].length, true);
        try { r.setStart(...a); r.setEnd(b[0], Math.min(b[1], b[0].data.length)); } catch (_) { continue; }
        ranges.push(r);
      }
      if (css && ranges.length) CSS.highlights.set('doc-find', new Highlight(...ranges));
      return ranges.length;
    },
    show(i) {
      const r = ranges[i];
      if (!r) return;
      const d = r.startContainer.parentElement.closest('details:not([open])');
      if (d) d.open = true;
      const b = r.getBoundingClientRect(), s = scroller.getBoundingClientRect();
      if (b.top < s.top + 20 || b.bottom > s.bottom - 60) scroller.scrollTop += b.top - s.top - s.height * 0.35;
      // Sideways scrollers inside the document (wide tables, code).
      for (let p = r.startContainer.parentElement; p && p !== scroller.parentElement; p = p.parentElement || p.getRootNode().host) { // out of a shadow root too
        if (p.scrollWidth > p.clientWidth + 1 && getComputedStyle(p).overflowX !== 'visible') { const [left, right] = uncovered(p, r.startContainer.parentElement), n = r.getBoundingClientRect(); if (n.left < left || n.right > right) p.scrollLeft += n.left - left - (right - left) * 0.3; }
      }
      if (css) CSS.highlights.set('doc-find-now', new Highlight(r));
      else {
        const n = r.getBoundingClientRect(), t = scroller.getBoundingClientRect();
        if (!box) { box = document.createElement('div'); box.className = 'pr-hit'; scroller.append(box); }
        Object.assign(box.style, { left: `${n.left - t.left + scroller.scrollLeft - 2}px`, top: `${n.top - t.top + scroller.scrollTop - 2}px`, width: `${n.width + 4}px`, height: `${n.height + 4}px` });
      }
    },
    clear,
  };
}

const dataUrl = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });

// A PNG of the visible part of an element. The browser has no "screenshot this",
// but it can draw an SVG that contains HTML, so the visible part is copied into
// one together with the page's style sheets and pictures.
export async function domSnapshot(node, { scale, css: extra = '' } = {}) {
  const view = node.getBoundingClientRect();
  const w = Math.round(view.width), h = Math.round(view.height);
  if (!w || !h) throw new Error('Nothing on screen');
  const jobs = [];
  const root = document.documentElement;
  function copy(n) {
    if (n.nodeType === 3) return n.cloneNode();
    if (n.nodeType !== 1 || /^(SCRIPT|IFRAME|LINK)$/.test(n.nodeName)) return null;
    let c;
    if (n.nodeName === 'CANVAS') { c = document.createElement('img'); c.setAttribute('style', n.getAttribute('style') || ''); c.className = n.className; if (n.width && n.height) c.src = n.toDataURL(); if (!n.style.width) { c.style.width = `${n.offsetWidth}px`; c.style.height = `${n.offsetHeight}px`; } return c; }
    c = n.cloneNode(false);
    if (n.nodeName === 'IMG') {
      c.removeAttribute('loading');
      if (/^(blob|http)/.test(n.src)) { c.removeAttribute('src'); jobs.push(fetch(n.src).then((r) => r.blob()).then(dataUrl).then((u) => { c.src = u; }).catch(() => {})); }
      // Lazy pictures have no size in the copy. (Layout size: a zoom is applied again.)
      if (n.offsetWidth) { c.style.width = `${n.offsetWidth}px`; c.style.height = `${n.offsetHeight}px`; }
      return c;
    }
    // A held column: nothing scrolls in the copy, so it is moved by as much.
    if (/^T[HD]$/.test(n.nodeName) && n.matches('.tf-pin :first-child')) {
      const a = n.getBoundingClientRect(), b = n.parentElement.getBoundingClientRect();
      c.style.position = 'relative'; c.style.inset = 'auto';
      c.style.left = `${getComputedStyle(n).direction === 'rtl' ? a.right - b.right : a.left - b.left}px`;
    }
    if (n.nodeName === 'OPTION' && n.selected) c.setAttribute('selected', '');
    if (n.nodeName === 'INPUT') { if (n.checked) c.setAttribute('checked', ''); if (n.type !== 'checkbox') c.setAttribute('value', n.value); }
    // Scrolled boxes: shift the content instead.
    const sx = n.scrollLeft, sy = n.scrollTop;
    const big = n.childElementCount > 30;
    for (const k of (n.shadowRoot || n).childNodes) {
      if (big && k.nodeType === 1) { // what is off screen only needs its height
        const r = k.getBoundingClientRect();
        if (r.height && (r.bottom < view.top - 50 || r.top > view.bottom + 50) && getComputedStyle(k).position !== 'absolute' && k.nodeName !== 'TR' && k.nodeName !== 'LI') {
          const s = getComputedStyle(k), d = document.createElement('div');
          d.setAttribute('style', `height:${r.height}px;margin:${s.marginTop} 0 ${s.marginBottom};flex-shrink:0`);
          if (r.top <= view.bottom + 50) c.append(d);
          continue;
        }
        if (getComputedStyle(k).position === 'absolute' && (r.bottom < view.top - 50 || r.top > view.bottom + 50)) continue;
      }
      const q = copy(k);
      if (q) c.append(q);
    }
    if (sx || sy) {
      const inner = document.createElement('div');
      inner.setAttribute('style', `position:relative;transform:translate(${-sx}px,${-sy}px);width:${n.scrollWidth}px;height:${n.scrollHeight}px`);
      inner.append(...c.childNodes);
      c.append(inner);
      c.style.overflow = 'hidden';
    }
    return c;
  }
  const html = copy(node);
  html.style.width = `${w}px`; html.style.height = `${h}px`; html.style.position = 'relative'; html.style.inset = 'auto';
  await Promise.all(jobs);
  let css = '';
  for (const s of document.styleSheets) { try { for (const r of s.cssRules) if (r.type !== CSSRule.FONT_FACE_RULE && r.type !== CSSRule.IMPORT_RULE) css += `${r.cssText}\n`; } catch (_) { /* another origin's */ } }
  css += '*{scrollbar-width:none!important}*::-webkit-scrollbar{display:none!important}';
  css += extra; // of a shadow root, which the page's list leaves out
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('width', w); svg.setAttribute('height', h);
  svg.setAttribute('data-theme', root.getAttribute('data-theme') || '');
  const st = getComputedStyle(root);
  svg.setAttribute('style', `${root.getAttribute('style') || ''};font-size:${st.fontSize};font-family:${st.fontFamily.replace(/"/g, "'")}`);
  const sheet = document.createElementNS(NS, 'style');
  sheet.textContent = css;
  const fo = document.createElementNS(NS, 'foreignObject');
  fo.setAttribute('width', w); fo.setAttribute('height', h);
  const wrap = document.createElement('div');
  const bs = getComputedStyle(node);
  wrap.setAttribute('style', `width:${w}px;height:${h}px;overflow:hidden;background:var(--bg);color:${bs.color};font:${bs.font.replace(/"/g, "'")}`);
  // Empty shells of the ancestors, so that rules like ".dark .page" still match.
  let outer = html;
  for (let a = node.parentElement; a && a !== document.body; a = a.parentElement) {
    if (!a.className || typeof a.className !== 'string') continue;
    const d = document.createElement('div');
    d.className = a.className;
    d.setAttribute('style', `${a.getAttribute('style') || ''};display:contents!important`);
    d.append(outer); outer = d;
  }
  wrap.append(outer);
  fo.append(wrap);
  svg.append(sheet, fo);
  // XML can't hold control characters, and a file's text may.
  const xml = new XMLSerializer().serializeToString(svg).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '');
  const im = new Image();
  im.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
  await im.decode();
  const k = scale || Math.min(window.devicePixelRatio || 1, 2);
  const c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  const g = c.getContext('2d');
  g.scale(k, k);
  g.drawImage(im, 0, 0, w, h);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('No picture'))), 'image/png'));
}
