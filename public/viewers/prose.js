// Formatted text in the page: sanitised HTML with its code coloured, formulas
// and diagrams drawn, and pictures taken from the files next to the document.
// Used by the Markdown and notebook viewers.
import { repeatsTooMuch } from './svg-parse.js';
import { sanitizeHtml } from './sanitize.js';
import { parseMarkdown } from './md-parse.js';
import { highlight, languageOf } from './highlight.js';
import '../table-fit.js'; // -> HearthTables, also used by the chat view
import { el, ico, safeHref, openLink } from './doc-ui.js';

const VENDOR = new URL('../vendor/', import.meta.url).href;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon' };

let katexP = null;
function loadKatex() {
  return katexP || (katexP = (async () => {
    await new Promise((resolve, reject) => {
      const l = document.createElement('link');
      l.rel = 'stylesheet'; l.href = `${VENDOR}katex/katex.min.css`;
      l.onload = resolve; l.onerror = () => reject(new Error('katex css'));
      document.head.append(l);
    });
    if (!window.katex) await new Promise((resolve, reject) => { const s = document.createElement('script'); s.src = `${VENDOR}katex/katex.min.js`; s.onload = resolve; s.onerror = () => reject(new Error('katex')); document.head.append(s); });
    return window.katex;
  })().catch((e) => { katexP = null; throw e; }));
}

// One place per open document for what has to be freed: blob URLs, the worker.
export function createProse(ctx, { dark = ctx.dark, base = '' } = {}) {
  const urls = [];
  let worker = null, timer = 0, seq = 0, dead = false;
  const jobs = new Map();
  const queue = [];
  const blobUrl = (data, type) => { const u = URL.createObjectURL(new Blob([data], { type })); urls.push(u); return u; };

  const io = new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) { io.unobserve(e.target); const f = e.target._draw; delete e.target._draw; if (f) f(); }
  }, { rootMargin: '600px' });
  const later = (node, f) => { node._draw = f; io.observe(node); };

  // --- Diagrams ---------------------------------------------------------------
  function runWorker(text) {
    return new Promise((resolve, reject) => { queue.push({ id: ++seq, text, resolve, reject }); step(); });
  }
  function step() {
    if (jobs.size || !queue.length || dead) return;
    const j = queue.shift();
    jobs.set(j.id, j);
    if (!worker) {
      worker = new Worker(new URL('./mermaid-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }) => { const q = jobs.get(data.id); jobs.delete(data.id); clearTimeout(timer); if (q) { if (data.error) q.reject(new Error(data.error)); else q.resolve(data.svg); } step(); };
      worker.onerror = () => fail('The diagram library could not be loaded');
    }
    worker.postMessage({ id: j.id, text: j.text, dark });
    timer = setTimeout(() => fail('This diagram takes too long to lay out'), 20000);
  }
  function fail(msg) {
    clearTimeout(timer);
    if (worker) { worker.terminate(); worker = null; }
    for (const j of jobs.values()) j.reject(new Error(msg));
    jobs.clear();
    step();
  }
  function diagram(pre, text) {
    const fig = el('figure', 'pr-diagram');
    fig.append(el('div', 'pr-wait', 'Diagram'));
    pre.replaceWith(fig);
    later(fig, async () => {
      try {
        const svg = await runWorker(text);
        if (dead) return;
        const im = el('img');
        im.alt = 'Diagram';
        // Inside <img> an SVG has no scripts, no links and no network. Safari
        // needs a real size instead of width="100%".
        const vb = /viewBox="([\d.eE+-]+) ([\d.eE+-]+) ([\d.]+) ([\d.]+)"/.exec(svg);
        const sized = vb ? svg.replace(/ width="100%"/, ` width="${vb[3]}" height="${vb[4]}"`) : svg;
        im.src = blobUrl(sized, 'image/svg+xml');
        if (vb) { im.width = Math.ceil(vb[3]); im.height = Math.ceil(vb[4]); im.style.minWidth = `${Math.round(vb[3] * 0.6)}px`; } // smaller would be unreadable: it scrolls
        fig.replaceChildren(im);
      } catch (e) {
        if (dead) return;
        const c = el('pre'); c.textContent = text;
        fig.replaceChildren(el('div', 'pr-error', `Diagram: ${e.message.split('\n')[0]}`), c);
      }
    });
  }

  // --- Pictures ----------------------------------------------------------------
  async function sibling(path) {
    const rel = decode(path.split(/[?#]/)[0]).replace(/^\.\//, '');
    if (!rel || rel.startsWith('/') || rel.includes('\0')) return null;
    return ctx.sibling(base + rel);
  }
  const decode = (s) => { try { return decodeURIComponent(s); } catch (_) { return s; } };
  function picture(img) {
    const src = img.getAttribute('data-src') || '';
    img.removeAttribute('data-src');
    img.loading = 'lazy'; img.decoding = 'async';
    const data = /^data:image\/(png|jpe?g|gif|webp|svg\+xml|bmp|avif)[;,]/i.test(src);
    const bomb = (bytes) => {
      const [a, b] = new Uint8Array(bytes.slice(0, 2));
      const utf16 = (a === 0xff && b === 0xfe) || (b === 0 && a) ? 'utf-16le' : (a === 0xfe && b === 0xff) || (a === 0 && b) ? 'utf-16be' : 'utf-8';
      return repeatsTooMuch(new TextDecoder(utf16).decode(bytes));
    };
    const note = (text, act) => {
      const b = el(act ? 'button' : 'span', 'pr-noimg', text);
      if (act) { b.type = 'button'; b.onclick = act; }
      img.replaceWith(b);
      return b;
    };
    if (data) { // drawn by <img>, so even an SVG is inert
      if (/^data:image\/svg/i.test(src)) {
        later(img, async () => {
          const buf = await fetch(src).then((r) => r.arrayBuffer()).catch(() => null);
          if (dead) return;
          if (buf && bomb(buf)) note('This picture is too complex to show'); else img.src = src;
        });
      } else img.src = src;
      return;
    }
    if (/^https?:/i.test(src) || src.startsWith('//')) {
      let host = src;
      try { host = new URL(src, 'https://x').hostname; } catch (_) { /* show it whole */ }
      const b = note(`${img.alt ? `${img.alt}: ` : ''}load picture from ${host}`, () => { const n = el('img'); n.alt = img.alt; n.referrerPolicy = 'no-referrer'; n.src = src; for (const a of ['width', 'height']) if (img.getAttribute(a)) n.setAttribute(a, img.getAttribute(a)); b.replaceWith(n); });
      return;
    }
    const type = MIME[src.split(/[?#]/)[0].split('.').pop().toLowerCase()];
    if (!type) { note(img.alt || src || 'Picture'); return; }
    if (!img.alt) img.alt = src.split('/').pop();
    later(img, async () => {
      const buf = await sibling(src);
      if (dead) return;
      if (buf && type === MIME.svg && bomb(buf)) note(`${img.alt} is too complex to show`);
      else if (buf) { img.onerror = () => note(`${img.alt} can't be shown`); img.src = blobUrl(buf, type); } else note(`Missing picture: ${src}`);
    });
  }

  // --- The finishing touches on sanitised HTML -----------------------------------
  function code(pre) {
    const lang = pre.getAttribute('data-lang') || '';
    const c = pre.querySelector('code');
    const text = pre.textContent.replace(/\n$/, '');
    if (lang === 'mermaid') { diagram(pre, text); return; }
    if (c && languageOf(lang)) c.replaceChildren(highlight(text, lang)); else if (c) c.textContent = text;
    const box = el('div', 'pr-code');
    pre.replaceWith(box);
    const copy = el('button', 'pr-copy');
    copy.type = 'button'; copy.append(ico('copy')); copy.setAttribute('aria-label', 'Copy code');
    copy.onclick = async () => { try { await navigator.clipboard.writeText(text); ctx.toast('Copied'); } catch (_) { const s = getSelection(); s.selectAllChildren(pre); ctx.toast('Selected: copy it with the browser'); } };
    copy.hidden = !text.trim();
    box.append(pre, copy);
  }
  function formulas(root) {
    const list = [...root.querySelectorAll('[data-math]')];
    if (!list.length) return;
    loadKatex().then(async (k) => {
      let until = performance.now() + 30;
      for (const n of list) {
        // A long paper has thousands: let the page breathe between them.
        if (performance.now() > until) { await new Promise((r) => setTimeout(r, 0)); until = performance.now() + 12; }
        if (dead) return;
        const t = n.textContent;
        if (t.length > 20000) continue; // not a formula; it stays as its source
        try { k.render(t, n, { displayMode: n.getAttribute('data-math') === 'block', throwOnError: false, strict: 'ignore', trust: false, maxExpand: 200, maxSize: 20 }); } catch (_) { n.textContent = t; }
      }
    }).catch(() => { /* the source stays readable */ });
  }
  function finish(root) {
    root.querySelectorAll('pre').forEach(code);
    root.querySelectorAll('img').forEach(picture);
    root.querySelectorAll('table').forEach((t) => { const w = el('div', 'pr-table'); if (t.dir) w.dir = t.dir; t.replaceWith(w); w.append(t); HearthTables.fitTable(t); });
    root.querySelectorAll('input[type=checkbox]').forEach((i) => { const li = i.closest('li'); if (li) li.classList.add('pr-task'); });
    root.querySelectorAll('a[href]').forEach((a) => {
      const h = a.getAttribute('href');
      if (/^(https?|mailto):/i.test(h) && safeHref(h)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; } else if (!h.startsWith('#')) { a.setAttribute('data-file', h); a.setAttribute('href', '#'); }
    });
    formulas(root);
    return root;
  }
  // Clicks on links inside a document. `anchor(id)` scrolls to a heading.
  function follow(root, anchor) {
    root.addEventListener('click', (e) => {
      const a = e.target.closest('a[href]');
      if (!a || !root.contains(a)) return;
      const file = a.getAttribute('data-file'), h = a.getAttribute('href');
      if (file) {
        e.preventDefault();
        const [path, frag] = decode(file).split('#');
        if (!path && frag) anchor(frag); else if (ctx.openFile) ctx.openFile(base + path); else ctx.toast(`Open ${path} from the file list`);
      } else if (h.startsWith('#')) { e.preventDefault(); if (h.length > 1) anchor(decode(h.slice(1))); } else { e.preventDefault(); openLink(h, ctx); }
    }, { signal: ctx.signal });
  }

  return {
    // -> { node, outline, front }
    // Short texts (notebook cells), at once. A block with thousands of markers takes
    // seconds and formats nothing useful: that one stays plain.
    markdown(text) {
      if (text.split(/\n\s*\n/).some((b) => b.length > 4000 && (b.match(/[[$*_!<`\\]/g) || []).length > 4000)) { const node = document.createDocumentFragment(), p = el('pre'); p.append(el('code', '', text)); node.append(p); return { node, outline: [], front: '' }; }
      const r = parseMarkdown(text);
      return { node: finish(sanitizeHtml(r.html)), outline: r.outline, front: r.front };
    },
    // A whole document, in a worker with a time limit
    async document(text) {
      const w = new Worker(new URL('./md-worker.js', import.meta.url), { type: 'module' });
      let t = 0, stop;
      try {
        const r = await new Promise((resolve, reject) => {
          stop = () => reject(new DOMException('Closed', 'AbortError'));
          ctx.signal.addEventListener('abort', stop, { once: true });
          if (ctx.signal.aborted) stop();
          w.onmessage = ({ data }) => (data.ok ? resolve(data.ok) : reject(new Error(/call stack/i.test(data.error) ? 'This file is nested too deeply to format; showing the text' : `This file can\u2019t be formatted (${String(data.error).split('\n')[0].slice(0, 120)})`)));
          w.onerror = (e) => { e.preventDefault(); reject(new Error('The Markdown formatter could not be loaded')); };
          t = setTimeout(() => reject(new Error('This file takes too long to format; showing the text')), 8000);
          w.postMessage(text);
        });
        clearTimeout(t);
        const node = document.createDocumentFragment();
        for (const part of r.parts) {
          node.append(finish(sanitizeHtml(part)));
          if (r.parts.length > 2) await new Promise((next) => setTimeout(next, 0));
          if (ctx.signal.aborted) throw new DOMException('Closed', 'AbortError');
        }
        return { node, outline: r.outline, front: r.front };
      } finally { clearTimeout(t); w.terminate(); ctx.signal.removeEventListener('abort', stop); }
    },
    html(text) { return finish(sanitizeHtml(text)); },
    follow, blobUrl,
    dispose() { dead = true; io.disconnect(); clearTimeout(timer); if (worker) worker.terminate(); worker = null; urls.forEach((u) => URL.revokeObjectURL(u)); },
  };
}
