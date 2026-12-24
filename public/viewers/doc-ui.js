// Small helpers shared by the document viewers (slides, docs, tables, …).
export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
const PATHS = {
  left: 'M15 5l-7 7 7 7', right: 'M9 5l7 7-7 7', up: 'M5 15l7-7 7 7', down: 'M5 9l7 7 7-7', close: 'M6 6l12 12M18 6L6 18',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1', search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5', filter: 'M4 5h16l-6 8v6l-4-2v-4z',
};
export function ico(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', width: '18', height: '18' })) s.setAttribute(k, v);
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', PATHS[name]);
  s.append(p);
  return s;
}
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Links in files are only followed after a tap, only to the web or mail, and the
// new page gets no handle on the dashboard.
export function safeHref(href) {
  try { const u = new URL(href); return /^(https?|mailto):$/.test(u.protocol) ? u.href : null; } catch (_) { return null; }
}
export function openLink(href, ctx) {
  const u = safeHref(href);
  if (!u) { ctx.toast(`Not a web link: ${String(href).slice(0, 80)}`); return; }
  window.open(u, '_blank', 'noopener,noreferrer');
}
export function toBlob(canvas) { return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('No picture'))), 'image/png')); }

// A find bar. run(text) starts a search and resolves to the number of hits;
// show(i) brings hit i on screen. -> { el, open(), close(), isOpen(), setCount(n) }
export function findBar({ run, show, onClose, signal, placeholder = 'Find' }) {
  const bar = el('div', 'du-find');
  bar.hidden = true;
  bar.setAttribute('role', 'search');
  const input = el('input');
  Object.assign(input, { type: 'search', placeholder, autocapitalize: 'off', autocomplete: 'off', spellcheck: false, enterKeyHint: 'search' });
  input.setAttribute('aria-label', placeholder);
  const out = el('output');
  const btn = (n, label, f) => { const b = el('button'); b.type = 'button'; b.append(ico(n)); b.setAttribute('aria-label', label); b.addEventListener('click', f); return b; };
  let total = 0, at = -1, seq = 0, timer = 0, last = '';
  const label = () => { out.textContent = !input.value ? '' : total ? `${at + 1} / ${total}` : 'None'; up.disabled = down.disabled = total < 1; };
  const step = (d) => { if (!total) return; at = (at + d + total) % total; label(); show(at); };
  const up = btn('up', 'Previous match', () => step(-1)), down = btn('down', 'Next match', () => step(1));
  async function go() {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q === last && total) return false;
    last = q;
    const my = ++seq;
    total = 0; at = -1;
    if (!q) { await run(''); label(); return true; }
    out.textContent = '…';
    let n = 0;
    try { n = await run(q); } catch (e) { if (my === seq) { label(); out.textContent = 'Failed'; } console.warn('find', e); return true; }
    if (my !== seq) return true;
    total = n; at = n ? 0 : -1;
    label();
    if (n) show(0);
    return true;
  }
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(go, 250); });
  input.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (!(await go())) step(e.shiftKey ? -1 : 1); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  });
  bar.append(input, out, up, down, btn('close', 'Close search', () => close()));
  const open = () => { bar.hidden = false; input.focus(); input.select(); };
  function close() { if (bar.hidden) return; bar.hidden = true; clearTimeout(timer); seq++; last = ''; total = 0; run(''); onClose && onClose(); }
  if (signal) signal.addEventListener('abort', () => clearTimeout(timer));
  // A long search may report more hits while it goes on.
  return { el: bar, open, close, isOpen: () => !bar.hidden, setCount(n) { if (n && !total) { total = n; at = 0; show(0); } total = n; label(); } };
}

export function panel(title, onClose) {
  const p = el('div', 'du-panel');
  const head = el('header');
  const name = el('span', '', title);
  const x = el('button', 'du-icon');
  x.type = 'button'; x.append(ico('close')); x.setAttribute('aria-label', 'Close');
  x.addEventListener('click', () => { p.hidden = true; onClose && onClose(); });
  const body = el('div');
  head.append(name, x);
  p.append(head, body);
  p.hidden = true;
  return { el: p, body, setTitle: (t) => { name.textContent = t; } };
}

// What the reader has selected, for the words sent along with "Ask".
export function selectionIn(root) {
  const s = window.getSelection && window.getSelection();
  if (!s || s.isCollapsed || !s.rangeCount || !root.contains(s.getRangeAt(0).commonAncestorContainer)) return '';
  const t = s.toString().replace(/\s+/g, ' ').trim();
  return t ? `, selected text: "${t.slice(0, 200)}${t.length > 200 ? '…' : ''}"` : '';
}

// Zoom gestures over a scroller: two fingers, trackpad pinch, Ctrl+wheel and
// double tap. The page keeps native scrolling for everything else.
//   apply(scale, cx, cy)  show the content scaled around a point (cheap, live)
//   commit(scale, cx, cy) the gesture ended: lay out at the new scale
export function pinchZoom(target, { apply, commit, onDouble, signal }) {
  const o = { signal, passive: false };
  let start = null, k = 1, c = [0, 0], wheelTimer = 0;
  const at = (x, y) => { const r = target.getBoundingClientRect(); return [x - r.left, y - r.top]; };
  const mid = (t) => at((t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2);
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) || 1;
  target.addEventListener('touchstart', (e) => { if (e.touches.length === 2) { e.preventDefault(); start = dist(e.touches); c = mid(e.touches); k = 1; } }, o);
  target.addEventListener('touchmove', (e) => {
    if (!start || e.touches.length !== 2) return;
    e.preventDefault();
    k = dist(e.touches) / start;
    apply(k, c[0], c[1]);
  }, o);
  const end = (e) => { if (start && e.touches.length < 2) { start = null; commit(k, c[0], c[1]); k = 1; } };
  target.addEventListener('touchend', end, o);
  target.addEventListener('touchcancel', end, o);
  for (const g of ['gesturestart', 'gesturechange']) target.addEventListener(g, (e) => e.preventDefault(), o); // Safari's own page zoom
  target.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    if (!wheelTimer) { k = 1; c = at(e.clientX, e.clientY); }
    k *= Math.exp(-e.deltaY * (e.deltaMode === 1 ? 16 : 1) * 0.01);
    apply(k, c[0], c[1]);
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => { wheelTimer = 0; commit(k, c[0], c[1]); k = 1; }, 140);
  }, o);
  let tapT = 0, tapP = null, moved = false;
  target.addEventListener('pointerdown', (e) => { moved = false; if (!e.isPrimary) moved = true; }, { signal });
  target.addEventListener('pointercancel', () => { moved = true; }, { signal });
  if (onDouble) target.addEventListener('pointerup', (e) => {
    if (moved || e.pointerType === 'mouse') return; // a mouse double click selects a word
    const p = at(e.clientX, e.clientY), now = performance.now();
    if (now - tapT < 320 && tapP && Math.hypot(p[0] - tapP[0], p[1] - tapP[1]) < 30) { onDouble(p[0], p[1]); tapT = 0; } else { tapT = now; tapP = p; }
  }, { signal });
}
