// PDF documents, drawn by Mozilla's pdf.js. An <iframe> shows only the first
// page on iPhones and gives no zoom, search or page number.
//
// pdf.js parses in its own worker and draws pictures; the scripting sandbox that
// would run a PDF's JavaScript is a separate file that isn't even vendored.
import { el, ico, findBar, panel, openLink, pinchZoom, selectionIn, toBlob } from './doc-ui.js';

const LIB = new URL('../vendor/pdfjs/', import.meta.url).href;
let lib = null;
const load = () => lib || (lib = import(`${LIB}pdf.min.mjs`).then((m) => { m.GlobalWorkerOptions.workerSrc = `${LIB}pdf.worker.min.mjs`; return m; }).catch((e) => { lib = null; throw e; }));

const GAP = 12;
const MAX_PIXELS = 6e6;  // per page canvas; the visible part is redrawn sharper
const MAX_SCALE = 10;
const MAX_PAGES = 50000;

export async function mount(body, ctx) {
  const [pdfjs, bytes] = await Promise.all([load(), ctx.bytes(), ctx.css('doc-ui.css'), ctx.css('pdf.css')]);
  const st = ctx.state || {};
  let dead = false;
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes.slice(0)), // pdf.js takes the buffer over; Ask and reload keep ours
    cMapUrl: `${LIB}cmaps/`, cMapPacked: true, standardFontDataUrl: `${LIB}standard_fonts/`, wasmUrl: `${LIB}wasm/`, iccUrl: `${LIB}iccs/`,
    enableXfa: false, isEvalSupported: false, stopAtErrors: false, maxImageSize: 60e6,
  });
  ctx.signal.addEventListener('abort', () => { dead = true; task.destroy(); });
  task.onPassword = (use, reason) => askPassword(body, use, reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
  let doc;
  try { doc = await task.promise; } catch (e) {
    if (ctx.signal.aborted) throw new DOMException('closed', 'AbortError');
    throw new Error(e && e.name === 'InvalidPDFException' ? 'This isn\'t a valid PDF, or it is still being written.' : `This PDF can't be opened (${(e && e.message) || e})`);
  }
  body.replaceChildren();
  const n = Math.min(doc.numPages, MAX_PAGES);
  let first;
  try { first = await doc.getPage(1); } catch (e) {
    task.destroy();
    if (ctx.signal.aborted) throw new DOMException('closed', 'AbortError');
    throw new Error('This PDF is damaged: its first page can\u2019t be read.');
  }
  if (n < doc.numPages) ctx.status(`Only the first ${n} pages are shown`);

  const root = el('div', 'du-root');
  const stage = el('div', 'du-stage');
  const scroll = el('div', 'du-scroll pd-scroll');
  scroll.tabIndex = 0;
  const inner = el('div', 'pd-pages');
  scroll.append(inner);
  stage.append(scroll);
  root.append(stage);
  body.append(root);
  let dark = !!st.dark;
  root.classList.toggle('pd-dark', dark);

  // Sizes are guessed from a dozen pages until each page has been opened: asking a
  // 3000-page datasheet for all of them takes many seconds.
  const sample = new Map([[0, first]]);
  const wanted = new Set(Array.from({ length: Math.min(n, 12) }, (_, k) => (n <= 12 || k < 6 ? k : Math.floor(((k - 5) * (n - 1)) / 6))));
  await Promise.all([...wanted].map(async (i) => { if (i) { const pg = await doc.getPage(i + 1).catch(() => null); if (pg) sample.set(i, pg); } }));
  if (dead) throw new DOMException('closed', 'AbortError');
  const sizeOf = (pg) => { const v = pg.getViewport({ scale: 1 }); return [Math.max(1, v.width), Math.max(1, v.height)]; };
  const usual = usualSize([...sample.values()].map(sizeOf));
  // w0, h0: the page's own size. w, h: the same times k, which brings a page wider
  // than the usual one (a fold-out drawing) down to the width of the screen.
  const pages = Array.from({ length: n }, (_, i) => { const s = sample.get(i), [w0, h0] = s ? sizeOf(s) : usual; return { i, w0, h0, w: w0, h: h0, k: 1, known: !!s, page: s || null, el: null, top: 0 }; });
  let scale = 1, fit = 1, zoom = st.zoom || 1;
  let W = 0, H = 0;

  function fitScale() {
    const w = scroll.clientWidth, room = Math.max(50, w - (w < 600 ? 0 : 48));
    const s = w < 600 ? room / usual[0] : Math.min(room / usual[0], 1.6);
    least = 1;
    for (const p of pages) { p.k = Math.min(1, room / (p.w0 * s)); p.w = p.w0 * p.k; p.h = p.h0 * p.k; least = Math.min(least, p.k); }
    return s;
  }
  let least = 1; // the smallest k
  function layout() {
    fit = fitScale();
    scale = fit * zoom;
    let y = GAP;
    W = scroll.clientWidth;
    for (const p of pages) W = Math.max(W, p.w * scale);
    for (const p of pages) { p.top = y; y += p.h * scale + GAP; }
    H = y + 56; // room for the page control under the last page
    inner.style.width = `${W}px`; inner.style.height = `${H}px`;
    for (const p of pages) if (p.el) place(p);
  }
  function place(p) {
    Object.assign(p.el.style, { left: `${Math.round((W - p.w * scale) / 2)}px`, top: `${p.top}px`, width: `${p.w * scale}px`, height: `${p.h * scale}px` });
    p.el.style.setProperty('--total-scale-factor', scale * p.k);
  }
  const pageAt = (y) => { let a = 0, b = n - 1; while (a < b) { const m = (a + b + 1) >> 1; if (pages[m].top <= y) a = m; else b = m - 1; } return a; };
  const current = () => pageAt(scroll.scrollTop + scroll.clientHeight * 0.4);

  // --- Rendering --------------------------------------------------------------
  async function open(p) {
    if (!p.page) p.page = await doc.getPage(p.i + 1);
    if (!p.known) {
      const [w, h] = sizeOf(p.page);
      p.known = true;
      if (Math.abs(w - p.w0) > 0.5 || Math.abs(h - p.h0) > 0.5) {
        const keep = mark();
        p.w0 = w; p.h0 = h;
        layout(); restore(keep);
      }
    }
    return p.page;
  }
  function shell(p) {
    p.el = el('div', 'pd-page');
    p.el.setAttribute('role', 'group'); // not img: that hides the text layer from a screen reader
    p.el.setAttribute('aria-label', `Page ${p.i + 1}`);
    inner.append(p.el);
    place(p);
    marks(p);
  }
  function drop(p) {
    if (p.job) { p.job.cancel(); p.job = null; }
    if (p.canvas) { p.canvas.width = p.canvas.height = 0; p.canvas = null; } // iOS frees canvas memory late otherwise
    if (p.sharp) { p.sharp.width = 0; p.sharp = null; }
    if (p.layer) { p.layer.cancel(); p.layer = null; }
    if (p.page) p.page.cleanup();
    if (p.el) p.el.remove();
    p.el = null; p.at = 0; p.text = false; p.bad = false;
  }
  const dpr = () => Math.min(window.devicePixelRatio || 1, 3);
  let queue = [], running = 0;
  function update() {
    if (dead) return;
    const t = scroll.scrollTop, h = scroll.clientHeight;
    const a = pageAt(t), b = pageAt(t + h);
    const lo = Math.max(0, a - 1), hi = Math.min(n - 1, b + 1);
    for (const p of pages) if (p.el && (p.i < lo - 1 || p.i > hi + 1)) drop(p);
    queue = [];
    for (let i = a; i <= b; i++) queue.push(pages[i]);
    if (hi > b) queue.push(pages[hi]);
    if (lo < a) queue.push(pages[lo]);
    for (const p of queue) if (!p.el) shell(p);
    pump();
    const c = current() + 1;
    pageBtn.textContent = `${c} / ${n}`;
    prev.disabled = scroll.scrollTop < 4; next.disabled = scroll.scrollTop + h > H - 4;
  }
  async function pump() {
    while (running < 1 && queue.length && !dead) {
      const p = queue.shift();
      running++;
      try { await render(p); } catch (e) { if (e && e.name !== 'RenderingCancelledException') { console.warn('pdf page', p.i + 1, e); if (p.el && !p.canvas && !p.bad) { p.bad = true; p.el.append(el('p', 'pd-bad', 'This page can\u2019t be drawn')); } } }
      running--;
    }
    if (!queue.length && !running) sharpenSoon();
  }
  async function render(p) {
    if (!p.el) return;
    const page = await open(p);
    if (!p.el || dead) return;
    const want = Math.min(scale * dpr(), Math.sqrt(MAX_PIXELS / (p.w * p.h)), 8192 / Math.max(p.w, p.h));
    if (!p.canvas || Math.abs(p.at / (want * p.k) - 1) > 0.02) {
      const c = document.createElement('canvas');
      const vp = page.getViewport({ scale: want * p.k });
      c.width = Math.max(1, Math.floor(vp.width)); c.height = Math.max(1, Math.floor(vp.height));
      if (p.job) p.job.cancel();
      c._scale = vp.scale;
      const job = p.job = page.render({ canvas: c, canvasContext: c.getContext('2d', { alpha: false }), viewport: vp, annotationMode: pdfjs.AnnotationMode.ENABLE });
      await job.promise;
      if (p.job === job) p.job = null;
      if (!p.el || dead) return;
      if (p.canvas) { p.canvas.replaceWith(c); p.canvas.width = 0; } else p.el.prepend(c);
      p.canvas = c; p.at = c._scale;
    }
    if (!p.text) {
      p.text = true;
      const box = el('div', 'pd-text');
      p.el.append(box);
      const vp = page.getViewport({ scale: scale * p.k });
      p.layer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }), container: box, viewport: vp });
      p.layer.render().catch(() => {});
      links(p, page);
    }
  }
  async function links(p, page) {
    const list = await page.getAnnotations({ intent: 'display' }).catch(() => []);
    if (!p.el || dead) return;
    const vp = page.getViewport({ scale: p.k });
    for (const a of list) {
      if (a.subtype !== 'Link' || !(a.url || a.unsafeUrl || a.dest)) continue;
      const r = [...vp.convertToViewportPoint(a.rect[0], a.rect[1]), ...vp.convertToViewportPoint(a.rect[2], a.rect[3])];
      const b = el('button', 'pd-link');
      b.type = 'button';
      b.setAttribute('aria-label', a.dest ? 'Go to linked page' : `Link: ${a.url || a.unsafeUrl}`);
      Object.assign(b.style, pct(p, Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.abs(r[2] - r[0]), Math.abs(r[3] - r[1])));
      b.addEventListener('click', () => (a.dest ? goDest(a.dest) : openLink(a.url || a.unsafeUrl, ctx)));
      p.el.append(b);
    }
  }
  const pct = (p, x, y, w, h) => ({ left: `${(x / p.w) * 100}%`, top: `${(y / p.h) * 100}%`, width: `${(w / p.w) * 100}%`, height: `${(h / p.h) * 100}%` });

  // Zoomed in further than a whole-page canvas can go: draw the visible part.
  let sharpTimer = 0;
  function sharpenSoon() { clearTimeout(sharpTimer); sharpTimer = setTimeout(sharpen, 160); }
  async function sharpen() {
    const t = scroll.scrollTop, l = scroll.scrollLeft, w = scroll.clientWidth, h = scroll.clientHeight, s = scale;
    for (let i = pageAt(t); i <= pageAt(t + h); i++) {
      const p = pages[i];
      if (!p.el || !p.canvas || p.at >= s * p.k * dpr() * 0.98) { if (p.sharp) { p.sharp.remove(); p.sharp = null; } continue; }
      const left = Math.round((W - p.w * s) / 2);
      const x0 = Math.max(0, l - left), y0 = Math.max(0, t - p.top), x1 = Math.min(p.w * s, l + w - left), y1 = Math.min(p.h * s, t + h - p.top);
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      const k = dpr();
      const c = document.createElement('canvas');
      c.className = 'pd-sharp';
      c.width = Math.round((x1 - x0) * k); c.height = Math.round((y1 - y0) * k);
      Object.assign(c.style, { left: `${x0}px`, top: `${y0}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px` });
      try {
        await p.page.render({ canvas: c, canvasContext: c.getContext('2d', { alpha: false }), viewport: p.page.getViewport({ scale: s * p.k * k }), transform: [1, 0, 0, 1, -x0 * k, -y0 * k], annotationMode: pdfjs.AnnotationMode.ENABLE }).promise;
      } catch (_) { return; }
      if (dead || !p.el || scale !== s) return;
      if (p.sharp) p.sharp.remove();
      p.canvas.after(c);
      p.sharp = c;
    }
  }

  // --- Moving about -------------------------------------------------------------
  const mark = () => { const i = pageAt(scroll.scrollTop + 1); return { page: i, y: (scroll.scrollTop - pages[i].top) / (pages[i].h * scale), x: W ? (scroll.scrollLeft + scroll.clientWidth / 2) / W : 0.5 }; };
  function restore(m) {
    const p = pages[Math.min(n - 1, m.page)];
    scroll.scrollTop = p.top + m.y * p.h * scale;
    scroll.scrollLeft = m.x * W - scroll.clientWidth / 2;
  }
  function goPage(i, y = 0) { const p = pages[Math.min(n - 1, Math.max(0, i))]; scroll.scrollTop = p.top + y * p.h * scale - GAP; update(); }
  async function goDest(dest) {
    try {
      const d = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
      if (!d) return;
      const i = typeof d[0] === 'object' ? await doc.getPageIndex(d[0]) : d[0];
      const p = pages[i];
      const page = await open(p);
      const kind = d[1] && d[1].name;
      const y = kind === 'XYZ' ? d[3] : /^FitB?H$/.test(kind) ? d[2] : null;
      const vy = typeof y === 'number' ? page.getViewport({ scale: 1 }).convertToViewportPoint(0, y)[1] / p.h0 : 0;
      goPage(i, Math.max(0, Math.min(0.95, vy)));
    } catch (_) { ctx.toast('That link has no target in this PDF'); }
  }
  function setZoom(z, cx = scroll.clientWidth / 2, cy = scroll.clientHeight / 2) {
    z = Math.min(MAX_SCALE / (fit * Math.max(0.15, least)), Math.max(1, z));
    if (Math.abs(z - 1) < 0.04) z = 1;
    const i = pageAt(scroll.scrollTop + cy), p = pages[i];
    const px = (scroll.scrollLeft + cx - (W - p.w * scale) / 2) / scale, py = (scroll.scrollTop + cy - p.top) / scale;
    zoom = z;
    inner.style.transform = '';
    for (const q of pages) if (q.sharp) { q.sharp.remove(); q.sharp = null; }
    layout();
    scroll.scrollTop = p.top + py * scale - cy;
    scroll.scrollLeft = px * scale + (W - p.w * scale) / 2 - cx;
    fitBtn.disabled = zoom === 1;
    update();
  }
  pinchZoom(scroll, {
    signal: ctx.signal,
    apply(k, x, y) { k = Math.max(0.7, Math.min(MAX_SCALE / (scale * Math.max(0.15, least)), k)); const ox = scroll.scrollLeft + x, oy = scroll.scrollTop + y; inner.style.transform = `translate(${ox - ox * k}px, ${oy - oy * k}px) scale(${k})`; },
    commit(k, x, y) { setZoom(zoom * k, x, y); },
    onDouble(x, y) { setZoom(zoom > 1.05 ? 1 : 2.5, x, y); },
  });
  let raf = 0;
  scroll.addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; update(); }); }, { passive: true, signal: ctx.signal });
  root.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'f') { e.preventDefault(); find.open(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === '+' || e.key === '=') setZoom(zoom * 1.25); else if (e.key === '-') setZoom(zoom / 1.25); else if (e.key === '0') setZoom(1);
    else if (e.key === 'n' || e.key === 'ArrowRight') goPage(current() + 1); else if (e.key === 'p' || e.key === 'ArrowLeft') goPage(current() - 1);
    else return;
    e.preventDefault();
  }, { signal: ctx.signal });

  // --- Page control, contents, search -------------------------------------------
  const pill = el('div', 'du-pill');
  const prev = el('button'), next = el('button'), pageBtn = el('button');
  for (const b of [prev, next, pageBtn]) b.type = 'button';
  prev.append(ico('up')); next.append(ico('down'));
  prev.setAttribute('aria-label', 'Previous page'); next.setAttribute('aria-label', 'Next page'); pageBtn.title = 'Go to page';
  prev.onclick = () => { const i = current(); goPage(scroll.scrollTop > pages[i].top + 40 ? i : i - 1); };
  next.onclick = () => goPage(current() + 1);
  pill.append(prev, pageBtn, next);
  stage.append(pill);
  pageBtn.onclick = () => {
    const input = el('input', 'du-input');
    Object.assign(input, { type: 'text', inputMode: 'numeric', value: String(current() + 1), enterKeyHint: 'go' });
    input.style.cssText = 'width:4.6em;flex:none;text-align:center;border-radius:999px';
    input.setAttribute('aria-label', `Page, 1 to ${n}`);
    let done = false;
    const close = (go) => { if (done) return; done = true; const v = parseInt(input.value, 10); input.replaceWith(pageBtn); if (go && v >= 1) goPage(Math.min(n, v) - 1); };
    input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); close(true); } else if (e.key === 'Escape') { e.stopPropagation(); close(false); } };
    input.onblur = () => close(true);
    pageBtn.replaceWith(input);
    input.focus(); input.select();
  };

  let hits = [], hitNow = -1, searchSeq = 0;
  const texts = new Map();
  async function textOf(i) {
    if (!texts.has(i)) {
      const p = pages[i];
      const page = p.page || await doc.getPage(i + 1);
      const tc = await page.getTextContent({ disableNormalization: true });
      const v = page.getViewport({ scale: 1 });
      const items = [];
      let s = '';
      for (const it of tc.items) { if (it.str === undefined) continue; items.push({ at: s.length, it }); s += it.str + (it.hasEOL ? '\n' : ''); }
      texts.set(i, { s, items, v, styles: tc.styles });
      if (!p.el && p !== pages[0]) { page.cleanup(); if (!p.known) p.page = null; }
    }
    return texts.get(i);
  }
  // How far into an item its k-th character starts, in proportion to a font like it.
  const ruler = document.createElement('canvas').getContext('2d');
  function widthTo(it, k, styles) {
    if (k >= it.str.length) return it.width;
    ruler.font = `20px ${(styles[it.fontName] || {}).fontFamily || 'sans-serif'}`;
    return (ruler.measureText(it.str.slice(0, k)).width / (ruler.measureText(it.str).width || 1)) * it.width;
  }
  // Where a match sits on its page, from the text items it runs through.
  function boxes(t, from, to) {
    const out = [];
    for (const { at, it } of t.items) {
      const a = Math.max(from, at) - at, b = Math.min(to, at + it.str.length) - at;
      if (b <= a || !it.str.length) continue;
      const [ta, tb, , , e, f] = it.transform;
      const h = it.height || Math.hypot(ta, tb), ang = Math.atan2(tb, ta);
      const [x0, x1] = [a, b].map((k) => (k ? widthTo(it, k, t.styles) : 0));
      const pt = (dx, dy) => t.v.convertToViewportPoint(e + dx * Math.cos(ang) - dy * Math.sin(ang), f + dx * Math.sin(ang) + dy * Math.cos(ang));
      const c = [pt(x0, -h * 0.25), pt(x1, h * 0.9)];
      out.push([Math.min(c[0][0], c[1][0]), Math.min(c[0][1], c[1][1]), Math.abs(c[1][0] - c[0][0]), Math.abs(c[1][1] - c[0][1])]);
    }
    return out;
  }
  function marks(p) {
    if (!p.el) return;
    p.el.querySelectorAll('.pd-hit').forEach((x) => x.remove());
    hits.forEach((h, k) => {
      if (h.i !== p.i) return;
      for (const b of h.boxes) { const d = el('div', `pd-hit${k === hitNow ? ' pd-now' : ''}`); Object.assign(d.style, pct(p, ...b.map((v) => v * p.k))); p.el.append(d); }
    });
  }
  const find = findBar({
    signal: ctx.signal, placeholder: 'Find in PDF',
    async run(q) {
      const my = ++searchSeq;
      hits = []; hitNow = -1;
      pages.forEach(marks);
      if (!q) return 0;
      const start = current();
      const flex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*'), 'giu'); // words may be split over lines
      const out = [];
      for (let k = 0; k < n && !dead; k++) {
        const i = (start + k) % n;
        const t = await textOf(i).catch(() => null);
        if (my !== searchSeq) return 0;
        if (!t) continue;
        flex.lastIndex = 0;
        for (let m; (m = flex.exec(t.s)) && out.length < 2000;) { if (!m[0].length) { flex.lastIndex++; continue; } out.push({ i, boxes: boxes(t, m.index, m.index + m[0].length) }); }
        if (k % 25 === 24) { ctx.status(`Searching page ${k + 1} of ${n}`); if (out.length && !hits.length) { hits = out; find.setCount(out.length); } else if (out.length) find.setCount(out.length); }
      }
      ctx.status(out.length >= 2000 ? 'More than 2000 matches; showing the first 2000' : '');
      hits = out;
      pages.forEach(marks);
      return out.length;
    },
    show(k) {
      const old = hits[hitNow];
      hitNow = k;
      const h = hits[k];
      if (!h) return;
      const p = pages[h.i];
      if (old && old.i !== h.i) marks(pages[old.i]);
      const b = (h.boxes[0] || [0, 0, 0, 0]).map((v) => v * p.k);
      const y = p.top + b[1] * scale, x = (W - p.w * scale) / 2 + b[0] * scale;
      if (y < scroll.scrollTop + 30 || y > scroll.scrollTop + scroll.clientHeight - 90) scroll.scrollTop = y - scroll.clientHeight * 0.35;
      if (x < scroll.scrollLeft || x + b[2] * scale > scroll.scrollLeft + scroll.clientWidth) scroll.scrollLeft = x - scroll.clientWidth * 0.3;
      marks(p);
      update();
    },
    onClose: () => { ctx.status(''); scroll.focus({ preventScroll: true }); },
  });
  root.prepend(find.el);
  ctx.button({ label: 'Find', onClick: () => (find.isOpen() ? find.close() : find.open()) });
  const outline = await doc.getOutline().catch(() => null);
  if (dead) throw new DOMException('closed', 'AbortError');
  if (outline && outline.length) {
    const p = panel('Contents');
    stage.append(p.el);
    let built = false;
    ctx.button({ label: 'Contents', onClick: () => {
      if (!built) {
        built = true;
        let count = 0;
        const add = (list, d) => { for (const o of list) { if (++count > 3000) return; const b = el('button', 'du-item', o.title || 'Untitled'); b.type = 'button'; b.style.paddingLeft = `${16 + Math.min(d, 6) * 14}px`; if (!d) b.style.fontWeight = '600'; b.onclick = () => { if (o.dest) goDest(o.dest); else if (o.url || o.unsafeUrl) openLink(o.url || o.unsafeUrl, ctx); if (root.clientWidth < 700) p.el.hidden = true; }; p.body.append(b); add(o.items || [], d + 1); } };
        add(outline, 0);
      }
      p.el.hidden = !p.el.hidden;
    } });
  }
  ctx.button({ label: 'Zoom out', title: 'Zoom out', onClick: () => setZoom(zoom / 1.4) });
  ctx.button({ label: 'Zoom in', title: 'Zoom in', onClick: () => setZoom(zoom * 1.4) });
  const fitBtn = ctx.button({ label: 'Fit width', onClick: () => setZoom(1) });
  fitBtn.disabled = zoom === 1;
  ctx.button({ label: 'Dark pages', pressed: dark, onClick: (b) => { dark = !dark; b.setAttribute('aria-pressed', String(dark)); root.classList.toggle('pd-dark', dark); } });

  let lastW = 0;
  const ro = new ResizeObserver(() => {
    if (scroll.clientWidth === lastW) { update(); return; }
    const m = lastW ? mark() : { page: st.page || 0, y: st.y || 0, x: st.x === undefined ? 0.5 : st.x };
    lastW = scroll.clientWidth;
    layout();
    if (pages[0].known) restore(m);
    if (m.page === 0 && m.y <= 0) scroll.scrollTop = 0;
    update();
  });
  ro.observe(scroll);
  scroll.focus({ preventScroll: true });

  return {
    dispose() { dead = true; clearTimeout(sharpTimer); ro.disconnect(); pages.forEach(drop); task.destroy(); root.remove(); },
    state: () => ({ ...mark(), zoom, dark }),
    async snapshot() {
      const k = Math.min(dpr(), 2), t = scroll.scrollTop, l = scroll.scrollLeft;
      const c = document.createElement('canvas');
      c.width = Math.round(scroll.clientWidth * k); c.height = Math.round(scroll.clientHeight * k);
      const g = c.getContext('2d');
      g.fillStyle = '#d8d8d8'; g.fillRect(0, 0, c.width, c.height);
      g.scale(k, k);
      for (const p of pages) {
        if (!p.el || !p.canvas) continue;
        const x = (W - p.w * scale) / 2 - l, y = p.top - t;
        g.drawImage(p.canvas, x, y, p.w * scale, p.h * scale);
        if (p.sharp) g.drawImage(p.sharp, x + parseFloat(p.sharp.style.left), y + parseFloat(p.sharp.style.top), parseFloat(p.sharp.style.width), parseFloat(p.sharp.style.height));
      }
      return toBlob(c);
    },
    context: () => `page ${current() + 1} of ${n}${zoom > 1.05 ? ', zoomed in' : ''}${selectionIn(root)}`,
  };
}

// The size most pages have; of equals the narrower, so that text is not made small
// by one wide drawing.
export function usualSize(sizes) {
  const count = new Map();
  for (const [w, h] of sizes) { const k = `${Math.round(w)}x${Math.round(h)}`, c = count.get(k) || { n: 0, size: [w, h] }; c.n++; count.set(k, c); }
  const fair = [...count.values()].filter((c) => c.size[0] >= 72);
  return (fair.length ? fair : [...count.values()]).sort((a, b) => b.n - a.n || a.size[0] - b.size[0])[0].size;
}

function askPassword(body, use, wrong) {
  const form = el('form', 'pd-pass');
  const input = el('input', 'du-input');
  Object.assign(input, { type: 'password', autocomplete: 'off', placeholder: 'Password' });
  input.setAttribute('aria-label', 'Password');
  const ok = el('button', 'fb-tool', 'Open');
  ok.type = 'submit';
  form.append(el('p', '', wrong ? 'That password didn\'t work. Try again.' : 'This PDF is protected by a password.'), input, ok);
  form.addEventListener('submit', (e) => { e.preventDefault(); ok.disabled = true; use(input.value); });
  body.replaceChildren(form);
  input.focus();
}
