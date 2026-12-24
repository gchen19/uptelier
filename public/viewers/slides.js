// PowerPoint decks (.pptx). The file is parsed to plain data (pptx-parse.js)
// and painted on a canvas (pptx-draw.js), so nothing in it can run, zoom stays
// sharp, and "Ask" gets a real picture of the slide.
import { PanZoom } from './panzoom.js';
import { openDeck } from './pptx-parse.js';
import { drawSlide, slideImages } from './pptx-draw.js';
import { el, ico, openLink, wait } from './doc-ui.js';

const PRESETS = new URL('../vendor/ooxml-presets/presets.json', import.meta.url);
let presets = null;
const loadPresets = () => presets || (presets = fetch(PRESETS).then((r) => { if (!r.ok) throw new Error('Could not load the shape library'); return r.json(); }).catch((e) => { presets = null; throw e; }));

const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', jfif: 'image/jpeg' };
const MAX_SIDE = 4096; // iOS refuses canvases over 16.7 million pixels
const KEEP = 5;        // rendered slides kept in memory

export async function mount(body, ctx) {
  const [bytes, shapes] = await Promise.all([ctx.bytes(), loadPresets(), ctx.css('slides.css')]);
  const deck = openDeck(bytes, shapes);
  const n = deck.slides.length;
  const st = ctx.state || {};
  let cur = Math.min(n - 1, Math.max(0, st.slide || 0));
  let dead = false;

  const root = el('div', 'sl-root');
  root.tabIndex = -1;
  const stage = el('div', 'sl-stage');
  const strip = el('div', 'sl-strip');
  const notes = el('div', 'sl-notes');
  root.append(stage, notes, strip);
  body.appendChild(root);

  // --- Pictures ------------------------------------------------------------
  const images = new Map(); // part -> { im, url } | null while unusable
  function loadImage(part) {
    if (images.has(part)) return images.get(part).p;
    const rec = { im: null, url: null };
    images.set(part, rec);
    rec.p = (async () => {
      const mime = MIME[part.split('.').pop().toLowerCase()];
      const data = mime && deck.media(part);
      if (!data) return;
      rec.url = URL.createObjectURL(new Blob([data], { type: mime }));
      const im = new Image(); // an <img> never runs an SVG's scripts or loads its links
      im.src = rec.url;
      try { await im.decode(); rec.im = im; } catch (_) { /* drawn as a placeholder */ }
    })();
    return rec.p;
  }
  function trimImages() {
    if (images.size < 40) return;
    const near = new Set();
    for (const i of [cur - 1, cur, cur + 1]) if (deck.slides[i]) for (const p of slideImages(deck.slide(i))) near.add(p);
    for (const [p, r] of images) if (!near.has(p) && images.size > 24) { if (r.url) URL.revokeObjectURL(r.url); images.delete(p); }
  }

  const failed = new Map();
  function slideOf(i) {
    if (failed.has(i)) return null;
    try { return deck.slide(i); } catch (e) { console.warn('slide', i + 1, e); failed.set(i, e); return null; }
  }
  function paint(g, i, px, links) {
    const s = slideOf(i);
    if (!s) {
      g.fillStyle = '#fff'; g.fillRect(0, 0, deck.width, deck.height);
      g.fillStyle = '#555'; g.font = `${deck.width / 40}px sans-serif`; g.textAlign = 'center';
      g.fillText('This slide could not be read', deck.width / 2, deck.height / 2);
      return;
    }
    drawSlide(g, s, { width: deck.width, height: deck.height, px, links, image: (p) => (images.get(p) || {}).im });
  }
  const ready = async (i) => { const s = slideOf(i); if (s) await Promise.all(slideImages(s).map(loadImage)); };

  // Slides rendered at the fitted size, so moving between them is instant.
  const cache = new Map(); // index -> { c, k, links }
  const pending = new Set();
  function bitmap(i, k) {
    if (i < 0 || i >= n) return null;
    const hit = cache.get(i);
    if (hit && hit.k >= k * 0.98) { cache.delete(i); cache.set(i, hit); return hit; }
    if (!pending.has(i)) {
      pending.add(i);
      ready(i).then(() => {
        pending.delete(i);
        if (dead) return;
        const links = [];
        const kk = Math.min(k, MAX_SIDE / deck.width, MAX_SIDE / deck.height);
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(deck.width * kk)); c.height = Math.max(1, Math.round(deck.height * kk));
        const g = c.getContext('2d');
        g.scale(c.width / deck.width, c.height / deck.height);
        paint(g, i, kk, links);
        cache.set(i, { c, k: kk === k ? k : Infinity, links });
        while (cache.size > KEEP) cache.delete(cache.keys().next().value);
        trimImages();
        pz.render();
      });
    }
    return hit || null;
  }

  // --- Stage ----------------------------------------------------------------
  let swipe = 0;       // finger offset in px while a fitted slide is dragged
  let anim = 0;
  let crisp = null;    // the visible part redrawn at the zoomed resolution
  let crispTimer = 0;
  const isFit = () => pz.fitted;
  class Stage extends PanZoom {
    panBy(dx, dy) {
      if (this.fitted) { swipe += dx; this.render(); return; }
      super.panBy(dx, dy);
      this._keep();
    }
    // Never smaller than the whole slide; zooming out to it fits again.
    zoomAt(x, y, k) {
      if (this.scale * k <= this._fitScale() * 1.01) { swipe = 0; this.fit(); return; }
      swipe = 0;
      super.zoomAt(x, y, k);
      this._keep();
    }
    _keep() { // a zoomed slide can't be pushed off the screen
      const lim = (t, size, view) => (size <= view ? (view - size) / 2 : Math.min(0, Math.max(view - size, t)));
      this.tx = lim(this.tx, deck.width * this.scale, this.w);
      this.ty = lim(this.ty, deck.height * this.scale, this.h);
    }
    _fitScale() { return super._fitScale() / 0.92 * (Math.min(this.w, this.h) < 500 ? 1 : 0.95); }
  }
  const pz = new Stage(stage, {
    bounds: [0, 0, deck.width, deck.height], flipY: false, maxZoom: 12,
    draw(g, v) {
      const k = Math.min(v.scale, pz._fitScale()) * v.dpr;
      const gap = 24 / v.scale;
      const shift = swipe / v.scale;
      for (const d of shift ? [0, shift > 0 ? -1 : 1] : [0]) {
        const b = bitmap(cur + d, k);
        const x = shift + d * (Math.max(deck.width, v.width / v.scale) + gap);
        if (d && !deck.slides[cur + d]) continue;
        if (b) g.drawImage(b.c, x, 0, deck.width, deck.height); else { g.fillStyle = '#fff'; g.fillRect(x, 0, deck.width, deck.height); }
      }
      const c = crisp;
      if (c && c.i === cur && Math.abs(c.scale - v.scale) < 1e-6 && !shift) {
        g.save(); g.setTransform(1, 0, 0, 1, Math.round((v.tx - c.tx) * v.dpr), Math.round((v.ty - c.ty) * v.dpr)); g.drawImage(c.c, 0, 0); g.restore();
      }
      if (v.scale > pz._fitScale() * 1.02 && !(c && c.i === cur && c.scale === v.scale && c.tx === v.tx && c.ty === v.ty)) {
        clearTimeout(crispTimer);
        crispTimer = setTimeout(sharpen, 110);
      }
      if (!shift) { bitmap(cur + 1, k); bitmap(cur - 1, k); }
    },
    onTap(p, at) {
      const b = cache.get(cur);
      const l = b && b.links.find((q) => p[0] >= q.x - 3 && p[0] <= q.x + q.w + 3 && p[1] >= q.y - 3 && p[1] <= q.y + q.h + 3);
      if (l) { openLink(l.href, ctx); return; }
      if (root.classList.contains('sl-full')) { if (isFit() && at[0] < pz.w * 0.2) go(cur - 1); else if (isFit() && at[0] > pz.w * 0.8) go(cur + 1); else idle(root.classList.contains('sl-idle')); }
    },
  });
  async function sharpen() {
    const i = cur, v = pz.view();
    await ready(i);
    if (dead || cur !== i || v.scale !== pz.scale || v.tx !== pz.tx || v.ty !== pz.ty) return;
    const c = crisp && crisp.c.width === pz.canvas.width && crisp.c.height === pz.canvas.height ? crisp.c : document.createElement('canvas');
    c.width = pz.canvas.width; c.height = pz.canvas.height;
    const g = c.getContext('2d');
    const k = v.scale * v.dpr;
    g.setTransform(k, 0, 0, k, v.tx * v.dpr, v.ty * v.dpr);
    paint(g, i, k, null);
    crisp = { c, i, scale: v.scale, tx: v.tx, ty: v.ty };
    pz.render();
  }

  // Letting go of a dragged slide turns the page or springs back.
  function slideTo(target, then) {
    cancelAnimationFrame(anim);
    const from = swipe, t0 = performance.now(), ms = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 200;
    const step = (t) => {
      const q = ms ? Math.min(1, (t - t0) / ms) : 1;
      swipe = from + (target - from) * (1 - (1 - q) ** 3);
      if (q >= 1) { swipe = 0; then && then(); }
      pz.render();
      if (q < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }
  let t0 = 0;
  const pointers = new Set();
  const on = (t, e, f, o) => t.addEventListener(e, f, { signal: ctx.signal, ...o });
  on(pz.canvas, 'pointerdown', (e) => { pointers.add(e.pointerId); t0 = performance.now(); if (anim) { cancelAnimationFrame(anim); anim = 0; swipe = 0; } });
  for (const type of ['pointerup', 'pointercancel']) on(pz.canvas, type, (e) => {
    pointers.delete(e.pointerId);
    if (!swipe || pointers.size) return;
    const quick = performance.now() - t0 < 350;
    const far = Math.abs(swipe) > (quick ? 30 : pz.w * 0.28);
    const d = swipe < 0 ? 1 : -1;
    if (far && deck.slides[cur + d] && type === 'pointerup') slideTo(-d * (Math.max(deck.width * pz.scale, pz.w) + 24), () => go(cur + d, true));
    else slideTo(0);
  });

  // --- Controls --------------------------------------------------------------
  const nav = el('div', 'sl-nav');
  const prev = el('button'), next = el('button'), count = el('span', 'sl-count');
  prev.type = next.type = 'button';
  prev.append(ico('left')); next.append(ico('right'));
  prev.setAttribute('aria-label', 'Previous slide'); next.setAttribute('aria-label', 'Next slide');
  count.setAttribute('aria-live', 'polite');
  on(prev, 'click', () => go(cur - 1)); on(next, 'click', () => go(cur + 1));
  nav.append(prev, count, next);
  const exit = el('button', 'sl-exit', 'Exit full screen');
  exit.type = 'button'; exit.hidden = true;
  on(exit, 'click', () => full(false));
  stage.append(nav, exit);

  function go(i, animated) {
    i = Math.min(n - 1, Math.max(0, i));
    if (i === cur && !animated) return;
    cur = i; swipe = 0; crisp = null;
    pz.fit();
    sync();
  }
  function sync() {
    count.textContent = `${cur + 1} / ${n}`;
    prev.disabled = cur === 0; next.disabled = cur === n - 1;
    const s = slideOf(cur);
    pz.canvas.setAttribute('aria-label', `Slide ${cur + 1} of ${n}. ${s ? s.text.slice(0, 2000) : ''}`);
    ctx.status(deck.slides[cur].hidden ? 'This slide is hidden in the slide show' : '');
    notes.replaceChildren(el('h3', '', 'Speaker notes'), s && s.notes ? el('div', '', s.notes) : el('div', 'sl-none', 'No notes on this slide'));
    notes.scrollTop = 0;
    [...strip.children].forEach((t, i) => { if (i === cur) t.setAttribute('aria-current', 'true'); else t.removeAttribute('aria-current'); });
    const t = strip.children[cur];
    // scrollIntoView would also scroll the page behind the overlay on iOS.
    if (t) { strip.scrollLeft = t.offsetLeft - strip.offsetLeft - (strip.clientWidth - t.offsetWidth) / 2; strip.scrollTop = t.offsetTop - strip.offsetTop - (strip.clientHeight - t.offsetHeight) / 2; }
  }

  let idleTimer = 0;
  function idle(show) {
    clearTimeout(idleTimer);
    root.classList.toggle('sl-idle', !show);
    if (show) idleTimer = setTimeout(() => root.classList.add('sl-idle'), 2600);
  }
  function full(yes) {
    root.classList.toggle('sl-full', yes);
    exit.hidden = !yes;
    if (yes) { idle(true); root.focus({ preventScroll: true }); } else { clearTimeout(idleTimer); root.classList.remove('sl-idle'); }
  }
  let showNotes = !!st.notes, showStrip = st.strip !== undefined ? st.strip : n > 1;
  const press = (b, v) => b.setAttribute('aria-pressed', String(v));
  const layout = () => { notes.hidden = !showNotes; strip.hidden = !showStrip; root.classList.toggle('sl-side', showNotes); root.classList.toggle('sl-nostrip', !showStrip); };
  ctx.button({ label: 'Notes', title: 'Speaker notes', pressed: showNotes, onClick: (b) => { showNotes = !showNotes; press(b, showNotes); layout(); } });
  if (n > 1) ctx.button({ label: 'Slides', title: 'Slide thumbnails', pressed: showStrip, onClick: (b) => { showStrip = !showStrip; press(b, showStrip); layout(); sync(); } }).classList.add('sl-btn-strip');
  ctx.button({ label: 'Full screen', onClick: () => full(true) });
  ctx.button({ label: 'Fit', title: 'Show the whole slide', onClick: () => { swipe = 0; pz.fit(); } });

  on(root, 'keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const step = { PageDown: 1, PageUp: -1, ' ': e.shiftKey ? -1 : 1, Enter: 1 }[e.key] || (isFit() && { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]);
    if (e.target.closest('button') && (e.key === ' ' || e.key === 'Enter')) return;
    if (step) go(cur + step);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(n - 1);
    else if (e.key === 'Escape' && root.classList.contains('sl-full')) full(false);
    else return;
    e.preventDefault(); e.stopPropagation();
  }, { capture: true });
  on(root, 'pointermove', (e) => { if (e.pointerType === 'mouse' && root.classList.contains('sl-full')) idle(true); });

  // --- Thumbnails: drawn when they scroll into view, one per idle moment ----
  const ratio = deck.height / deck.width;
  for (let i = 0; i < n; i++) {
    const b = el('button', `sl-thumb${deck.slides[i].hidden ? ' sl-hidden' : ''}`);
    b.type = 'button';
    b.style.aspectRatio = `${deck.width} / ${deck.height}`;
    b.setAttribute('aria-label', `Slide ${i + 1}${deck.slides[i].hidden ? ', hidden' : ''}`);
    b.append(el('span', '', String(i + 1)));
    on(b, 'click', () => go(i));
    strip.append(b);
  }
  const queue = [];
  let busy = false;
  async function drain() {
    if (busy) return;
    busy = true;
    while (queue.length && !dead) {
      const i = queue.shift(), b = strip.children[i];
      if (b.querySelector('canvas')) continue;
      await ready(i);
      if (dead) return;
      const c = document.createElement('canvas');
      c.width = 340; c.height = Math.max(1, Math.round(340 * ratio));
      const g = c.getContext('2d'), k = c.width / deck.width;
      g.scale(k, c.height / deck.height);
      paint(g, i, k, null);
      b.prepend(c);
      await wait(16);
    }
    busy = false;
  }
  const io = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { io.unobserve(e.target); queue.push([...strip.children].indexOf(e.target)); } drain(); }, { root: strip, rootMargin: '200px' });
  for (const t of strip.children) io.observe(t);

  layout();
  sync();
  if (st.view) pz.restore(st.view);
  root.focus({ preventScroll: true });

  return {
    dispose() {
      dead = true;
      clearTimeout(crispTimer); clearTimeout(idleTimer); cancelAnimationFrame(anim);
      io.disconnect(); pz.dispose(); cache.clear(); crisp = null;
      for (const r of images.values()) if (r.url) URL.revokeObjectURL(r.url);
      images.clear(); root.remove();
    },
    state: () => ({ slide: cur, view: pz.state(), notes: showNotes, strip: showStrip }),
    async snapshot() {
      await ready(cur);
      if (!isFit()) return pz.snapshot();
      const c = document.createElement('canvas');
      const k = 1600 / Math.max(deck.width, deck.height);
      c.width = Math.round(deck.width * k); c.height = Math.round(deck.height * k);
      const g = c.getContext('2d');
      g.scale(k, k);
      paint(g, cur, k, null);
      return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('No picture'))), 'image/png'));
    },
    context: () => { const s = slideOf(cur); return `slide ${cur + 1} of ${n}${s && s.title ? ` ("${s.title.slice(0, 80)}")` : ''}${isFit() ? '' : ', zoomed in'}`; },
  };
}
