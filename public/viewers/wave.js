// Waveforms: VCD and FST. A worker reads the file; the changes of the signals
// on screen are kept here, so panning and zooming only ever redraw.
import { frame, search, el } from './chip-panel.js';
import { changeAt, format, fmtTime, fmtFreq, defaultSignals, unknown } from './wave-data.js';
import { drawBit, drawBus, drawAnalog, extent, ticks, timeAt, xAt } from './wave-draw.js';

const RADIX = [['hex', 'Hex'], ['dec', 'Dec'], ['signed', 'Signed'], ['bin', 'Bin'], ['ascii', 'ASCII']];
const AXIS = 28;
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const SANS = '-apple-system, BlinkMacSystemFont, "SF Pro", system-ui, sans-serif';

export async function mount(body, ctx) {
  await Promise.all([ctx.css('chip.css'), ctx.css('wave.css')]);
  const bytes = await ctx.bytes();
  if (ctx.signal.aborted) throw new DOMException('closed', 'AbortError');
  const worker = new Worker(new URL('./wave-worker.js', import.meta.url), { type: 'module' });
  const kill = () => worker.terminate();
  ctx.signal.addEventListener('abort', kill);
  let onSignal = null;
  const W = await new Promise((resolve, reject) => {
    ctx.signal.addEventListener('abort', () => reject(new DOMException('closed', 'AbortError')));
    worker.onerror = (e) => { e.preventDefault(); reject(new Error(e.message ? `The waveform reader stopped: ${e.message}` : 'The waveform reader could not start.')); };
    worker.onmessage = ({ data: m }) => {
      if (m.type === 'progress') ctx.status(`Reading the waves… ${Math.round(m.f * 100)}%`);
      else if (m.type === 'loaded') resolve(m);
      else if (m.type === 'error') reject(new Error(m.message));
      else if (m.type === 'signal' && onSignal) onSignal(m);
    };
    worker.postMessage({ type: 'load', bytes, ext: ctx.ext }, [bytes]);
  }).catch((e) => { kill(); ctx.status(''); throw e; });
  worker.onerror = (e) => { e.preventDefault(); ctx.toast('Reading a signal failed.'); };

  const { times, vars, scopes, sec } = W;
  const start = W.start, end = Math.max(W.end, start + 1), span = end - start;
  const saved = ctx.state || {};
  const paths = scopes.map(() => null);
  const scopePath = (s) => (s < 0 ? '' : paths[s] !== null ? paths[s] : (paths[s] = (scopes[s].parent >= 0 ? scopePath(scopes[s].parent) + '.' : '') + scopes[s].name));
  const pathOf = (i) => { const v = vars[i], s = scopePath(v.scope); return (s ? s + '.' : '') + v.name + v.range; };

  const fr = frame(body);
  fr.main.classList.add('wave-main');
  const host = el('div', 'wave-host'), bar = el('div', 'wave-bar'), empty = el('div', 'wave-empty', 'No signals on screen. Open Signals to pick some.');
  const canvas = el('canvas');
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', `Waveforms in ${ctx.name}`);
  host.append(canvas, empty);
  fr.main.append(host, bar);
  const g = canvas.getContext('2d');

  // ---- state ----
  const sigs = new Map(); // id -> changes | null while loading
  let rows = []; // { v, radix, analog }
  let sel = -1, cursor = null, marker = null, scroll = 0;
  let w = 1, h = 1, dpr = 1, narrow = true, names = 0;
  const view = { t0: start, spp: 1, x0: 0, x1: 1 };
  let fitted = true;
  let raf = 0, dead = false;
  const C = {};
  function theme() {
    const s = getComputedStyle(body), get = (n, d) => s.getPropertyValue(n).trim() || d;
    Object.assign(C, {
      bg: get('--bg', '#111'), surface: get('--surface', '#222'), ink: get('--text', '#eee'), dim: get('--text-dim', '#999'), grid: get('--border', '#333'),
      bit: get('--st-done', '#5fd0a0'), bus: get('--st-work', '#7cb7ff'), real: get('--accent-gemini-text', '#c3abff'), bad: get('--bell', '#ff6b6b'), z: get('--accent-yolo-text', '#f5b83d'), cursor: get('--accent-hub', '#ff8a4c'), marker: get('--accent-gemini', '#b79bff'),
    });
  }
  theme();

  // ---- signals ----
  onSignal = ({ id, sig, error }) => {
    if (error) { sigs.delete(id); ctx.toast(error); rows = rows.filter((r) => vars[r.v].id !== id); } else sigs.set(id, sig);
    changed();
  };
  function need() {
    const ids = [...new Set(rows.map((r) => vars[r.v].id))].filter((i) => !sigs.has(i));
    if (ids.length) { ids.forEach((i) => sigs.set(i, null)); worker.postMessage({ type: 'signals', ids }); }
    // Signals nobody shows any more give their memory back.
    const used = new Set(rows.map((r) => vars[r.v].id));
    if (sigs.size > 200) for (const k of [...sigs.keys()]) if (!used.has(k)) sigs.delete(k);
  }
  const makeRow = (v, o = {}) => ({ v, radix: o.radix || (vars[v].type === 'integer' || vars[v].type === 'int' ? 'signed' : 'hex'), analog: o.analog !== undefined ? o.analog : vars[v].kind === 'real' });
  function add(list) { for (const v of list) if (!rows.some((r) => r.v === v)) rows.push(makeRow(v)); need(); changed(); }
  function remove(v) { const i = rows.findIndex((r) => r.v === v); if (i < 0) return; rows.splice(i, 1); if (sel >= rows.length) sel = rows.length - 1; changed(); }

  // ---- geometry ----
  const base = () => (narrow ? 50 : 32);
  const rowH = (r) => (r.analog ? Math.round(base() * (narrow ? 1.7 : 2.4)) : base());
  const tops = () => { let y = AXIS - scroll; return rows.map((r) => { const o = y; y += rowH(r); return o; }); };
  const total = () => rows.reduce((s, r) => s + rowH(r), 0);
  const traceW = () => Math.max(1, view.x1 - view.x0);
  function resize() {
    body.classList.toggle('chip-stack', body.clientWidth < 700 && body.clientHeight > body.clientWidth * 0.8);
    body.classList.toggle('chip-low', body.clientHeight < 460);
    const nw = Math.max(1, host.clientWidth), nh = Math.max(1, host.clientHeight), t = view.t0, s = view.spp * traceW();
    dpr = Math.min(window.devicePixelRatio || 1, 3);
    w = nw; h = nh;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
    narrow = w < 620;
    names = narrow ? 0 : Math.max(170, Math.min(300, Math.round(w * 0.24)));
    view.x0 = names; view.x1 = w;
    if (fitted) fit(); else { view.t0 = t; view.spp = s / traceW(); clamp(); }
    render();
  }
  const fitSpp = () => span / (traceW() * 0.97);
  function fit() { view.spp = fitSpp(); view.t0 = start - span * 0.01; fitted = true; }
  function clamp() {
    // From the whole run plus some air down to 40 pixels for one time step.
    view.spp = Math.max(1 / 40, Math.min(fitSpp() * 1.5, view.spp));
    const vis = view.spp * traceW(), air = vis * 0.4;
    view.t0 = Math.max(start - air, Math.min(end + air - vis, view.t0));
    if (vis > span + 2 * air) view.t0 = start - (vis - span) / 2;
  }
  function zoom(x, k) {
    const t = timeAt(view, x);
    view.spp /= k;
    view.spp = Math.max(1 / 40, Math.min(fitSpp() * 1.5, view.spp));
    view.t0 = t - (x - view.x0) * view.spp;
    fitted = false; clamp(); render();
  }
  function pan(dx) { view.t0 -= dx * view.spp; fitted = false; clamp(); render(); }
  function scrollBy(dy) { const max = Math.max(0, total() - (h - AXIS)); const s = Math.max(0, Math.min(max, scroll + dy)); if (s !== scroll) { scroll = s; render(); } }
  function reveal(t) {
    const x = xAt(view, t), m = Math.min(60, traceW() * 0.12);
    if (x < view.x0 + m || x > view.x1 - m) { view.t0 = t - traceW() / 2 * view.spp; fitted = false; clamp(); }
  }

  // ---- drawing ----
  function render() { if (!raf && !dead) raf = requestAnimationFrame(() => { raf = 0; paint(); }); }
  const clip = (s, px, font) => { g.font = font; if (g.measureText(s).width <= px) return s; let n = s.length; while (n > 1 && g.measureText(s.slice(0, n) + '…').width > px) n--; return s.slice(0, n) + '…'; };
  function valueAt(r, t) {
    const s = sigs.get(vars[r.v].id);
    if (!s || t === null) return null;
    const i = changeAt(s, times, t);
    return i < 0 ? { text: '–', bad: false } : { text: format(s, i, r.radix), bad: s.kind !== 'real' && s.kind !== 'text' && unknown(s, i) === 1 };
  }
  function paint() {
    if (dead) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = C.bg; g.fillRect(0, 0, w, h);
    const ys = tops(), { list, minor } = ticks(view, sec);
    // Grid
    g.strokeStyle = C.grid; g.lineWidth = 1; g.globalAlpha = 0.55; g.beginPath();
    for (const t of list) if (t.x >= view.x0) { const x = Math.round(t.x) + 0.5; g.moveTo(x, AXIS); g.lineTo(x, h); }
    g.stroke(); g.globalAlpha = 1;
    // Rows
    g.save(); g.beginPath(); g.rect(0, AXIS, w, h - AXIS); g.clip();
    const font = `500 ${narrow ? 12 : 11.5}px ${MONO}`;
    rows.forEach((r, i) => {
      const y = ys[i], rh = rowH(r);
      if (y > h || y + rh < AXIS) return;
      if (i === sel) { g.fillStyle = C.cursor; g.globalAlpha = 0.1; g.fillRect(0, y, w, rh); g.globalAlpha = 1; g.fillRect(0, y, 3, rh); }
      const s = sigs.get(vars[r.v].id), y0 = y + (narrow ? 20 : 5), y1 = y + rh - (narrow ? 5 : 5);
      if (s) {
        g.save(); g.beginPath(); g.rect(view.x0, y, view.x1 - view.x0, rh); g.clip();
        if (r.analog && s.kind !== 'text') {
          drawAnalog(g, s, times, view, end, y0, y1, C, r.radix === 'signed');
        } else if (s.kind === 'bit') drawBit(g, s, times, view, end, y0, y1, C);
        else drawBus(g, s, times, view, end, y0, y1, C, r.radix, font);
        g.restore();
      }
      g.strokeStyle = C.grid; g.globalAlpha = 0.5; g.beginPath(); g.moveTo(0, Math.round(y + rh) - 0.5); g.lineTo(w, Math.round(y + rh) - 0.5); g.stroke(); g.globalAlpha = 1;
      if (narrow) label(r, i, y, s, 10, w - 10, y + 14);
    });
    if (!narrow) {
      g.fillStyle = C.surface; g.fillRect(0, AXIS, names, h - AXIS);
      rows.forEach((r, i) => {
        const y = ys[i], rh = rowH(r);
        if (y > h || y + rh < AXIS) return;
        if (i === sel) { g.fillStyle = C.cursor; g.globalAlpha = 0.14; g.fillRect(0, y, names, rh); g.globalAlpha = 1; g.fillRect(0, y, 3, rh); }
        label(r, i, y, sigs.get(vars[r.v].id), 12, names - 10, y + rh / 2 + 4);
      });
      g.fillStyle = C.grid; g.fillRect(names - 1, 0, 1, h);
    }
    // Scroll hint
    const th = total(), room = h - AXIS;
    if (th > room + 1) { const k = room / th; g.fillStyle = C.dim; g.globalAlpha = 0.45; g.fillRect(w - 4, AXIS + scroll * k + 2, 3, Math.max(20, room * k - 4)); g.globalAlpha = 1; }
    g.restore();
    // Axis
    g.fillStyle = C.surface; g.fillRect(0, 0, w, AXIS);
    g.fillStyle = C.grid; g.fillRect(0, AXIS - 1, w, 1);
    g.strokeStyle = C.dim; g.globalAlpha = 0.6; g.beginPath();
    if (minor / view.spp > 5) for (let n = Math.ceil(view.t0 / minor); n * minor < timeAt(view, view.x1); n++) { const x = Math.round(xAt(view, n * minor)) + 0.5; if (x >= view.x0) { g.moveTo(x, AXIS - 5); g.lineTo(x, AXIS - 1); } }
    g.stroke(); g.globalAlpha = 1;
    g.font = `500 11px ${SANS}`; g.fillStyle = C.dim;
    const flags = [flag(marker, 'M'), flag(cursor, '')];
    for (const t of list) {
      const x = Math.round(t.x), a = x - g.measureText(t.label).width / 2, b = 2 * x - a;
      if (a < view.x0 + 2 || b > w - 2 || flags.some((f) => f && a < f.bx + f.tw + 4 && b > f.bx - 4)) continue;
      g.fillText(t.label, a, 16);
    }
    line(flags[0], C.marker);
    line(flags[1], C.cursor);
  }
  // Name and, at the cursor, the value of a row.
  function label(r, i, y, s, xa, xb, base) {
    const v = vars[r.v], val = valueAt(r, cursor), nf = `${i === sel ? 600 : 500} ${narrow ? 12 : 12.5}px ${SANS}`, vf = `600 ${narrow ? 12 : 11.5}px ${MONO}`;
    let vw = 0;
    if (val) {
      const t = clip(val.text, (xb - xa) * 0.55, vf);
      vw = g.measureText(t).width;
      if (narrow) { g.fillStyle = C.bg; g.globalAlpha = 0.85; g.fillRect(xb - vw - 4, base - 12, vw + 8, 16); g.globalAlpha = 1; }
      g.fillStyle = val.bad ? C.bad : C.cursor; g.fillText(t, xb - vw, base);
      vw += 10;
    } else if (!s) { g.font = nf; g.fillStyle = C.dim; g.fillText('…', xb - 12, base); vw = 20; }
    const full = v.name + v.range, name = clip(full, xb - xa - vw, nf);
    if (narrow) { const nw = g.measureText(name).width; g.fillStyle = C.bg; g.globalAlpha = 0.7; g.fillRect(xa - 3, base - 12, nw + 6, 16); g.globalAlpha = 1; }
    if (name === full && v.range) { g.fillStyle = C.ink; g.fillText(v.name, xa, base); const nw = g.measureText(v.name).width; g.fillStyle = C.dim; g.fillText(v.range, xa + nw, base); } else { g.fillStyle = C.ink; g.fillText(name, xa, base); }
    if (r.analog && s && rowH(r) > 60) {
      const e = extent(s, r.radix === 'signed');
      if (e.max >= e.min) { g.font = `10px ${MONO}`; g.fillStyle = C.dim; const f = (x) => String(+x.toPrecision(4)); g.fillText(f(e.max), xa, narrow ? base + 16 : y + 13); if (e.max > e.min) g.fillText(f(e.min), xa, y + rowH(r) - 8); }
    }
  }
  // Where the cursor or marker line and its time go; null off screen.
  function flag(t, tagText) {
    if (t === null) return null;
    const x = xAt(view, t);
    if (x < view.x0 - 1 || x > view.x1 + 1) return null;
    const font = g.font;
    g.font = `600 11px ${SANS}`;
    const s = (tagText ? tagText + ' ' : '') + fmtTime(t * sec, view.spp * sec), tw = g.measureText(s).width + 12;
    g.font = font;
    return { x, s, tw, bx: Math.max(view.x0 + 2, Math.min(w - tw - 2, x - tw / 2)) };
  }
  function line(f, color) {
    if (!f) return;
    g.strokeStyle = color; g.lineWidth = 1.5; g.beginPath(); g.moveTo(f.x, AXIS - 6); g.lineTo(f.x, h); g.stroke();
    g.font = `600 11px ${SANS}`;
    g.fillStyle = color; g.beginPath(); rr(f.bx, 3, f.tw, 18, 5); g.fill();
    g.fillStyle = C.bg; g.fillText(f.s, f.bx + 6, 16);
  }
  function rr(x, y, ww, hh, r) { g.moveTo(x + r, y); g.arcTo(x + ww, y, x + ww, y + hh, r); g.arcTo(x + ww, y + hh, x, y + hh, r); g.arcTo(x, y + hh, x, y, r); g.arcTo(x, y, x + ww, y, r); g.closePath(); }

  // ---- fingers, mouse, keys ----
  const ac = new AbortController(), o = { signal: ac.signal };
  const pts = new Map();
  let down = null, pinch = null, glide = 0;
  const at = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const coarse = () => matchMedia('(pointer: coarse)').matches;
  const rowAt = (y) => { const ys = tops(); return y < AXIS ? -1 : rows.findIndex((r, i) => y >= ys[i] && y < ys[i] + rowH(r)); };
  function stopGlide() { cancelAnimationFrame(glide); glide = 0; }
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button > 1) return;
    stopGlide();
    try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* gone already */ }
    const p = at(e);
    pts.set(e.pointerId, p);
    pinch = null;
    if (pts.size > 1) { down = null; return; }
    const reach = coarse() ? 18 : 6, near = (t) => t !== null && Math.abs(xAt(view, t) - p[0]) < reach && p[0] >= view.x0;
    // The lines are dragged by their flag in the axis.
    const grab = p[1] < AXIS + (coarse() ? 10 : 0) ? (near(cursor) ? 'cursor' : near(marker) ? 'marker' : '') : '';
    down = { p, t: performance.now(), mode: grab || '', vx: 0, last: performance.now() };
  }, o);
  canvas.addEventListener('pointermove', (e) => {
    const prev = pts.get(e.pointerId);
    if (!prev) { if (e.pointerType === 'mouse') { const [x] = at(e); canvas.style.cursor = x < view.x0 ? 'pointer' : 'crosshair'; } return; }
    const p = at(e);
    pts.set(e.pointerId, p);
    if (pts.size > 1) {
      const [a, b] = [...pts.values()], d = Math.max(20, Math.hypot(a[0] - b[0], a[1] - b[1])), c = (a[0] + b[0]) / 2;
      if (pinch) { pan(c - pinch.c); zoom(c, d / pinch.d); }
      pinch = { d, c };
      return;
    }
    if (!down) return;
    const dx = p[0] - prev[0], dy = p[1] - prev[1];
    if (down.mode === 'cursor' || down.mode === 'marker') {
      const t = Math.max(start, Math.min(end, Math.round(timeAt(view, p[0]))));
      if (down.mode === 'cursor') cursor = t; else marker = t;
      down.moved = true; read(); render();
      return;
    }
    if (!down.mode) {
      const X = Math.abs(p[0] - down.p[0]), Y = Math.abs(p[1] - down.p[1]);
      if (Math.max(X, Y) < 6) return;
      down.mode = Y > X || down.p[0] < view.x0 ? 'scroll' : 'pan';
      down.moved = true;
      if (down.mode === 'pan') pan(p[0] - down.p[0]); else scrollBy(down.p[1] - p[1]);
      return;
    }
    if (down.mode === 'scroll') { scrollBy(-dy); return; }
    const now = performance.now();
    down.vx = 0.7 * down.vx + 0.3 * dx / Math.max(1, now - down.last); down.last = now;
    pan(dx);
  }, o);
  const up = (e) => {
    if (!pts.delete(e.pointerId)) return;
    pinch = null;
    const d = down;
    down = null;
    // After a pinch the finger that stays down goes on panning.
    if (pts.size === 1) { const p = [...pts.values()][0]; down = { p, t: 0, mode: 'pan', moved: true, vx: 0, last: performance.now() }; return; }
    if (!d || e.type !== 'pointerup') return;
    if (!d.moved && performance.now() - d.t < 500) { tap(d.p); return; }
    // A flick keeps going for a moment.
    if (d.mode === 'pan' && performance.now() - d.last < 60 && Math.abs(d.vx) > 0.25) {
      let v = d.vx, last = performance.now();
      const step = (n) => { const dt = Math.min(40, n - last); last = n; v *= Math.exp(-dt / 260); const t = view.t0; pan(v * dt); if (Math.abs(v) > 0.02 && view.t0 !== t && !dead) glide = requestAnimationFrame(step); };
      glide = requestAnimationFrame(step);
    }
  };
  canvas.addEventListener('pointerup', up, o);
  canvas.addEventListener('pointercancel', up, o);
  function tap([x, y]) {
    const i = rowAt(y);
    if (i >= 0) sel = i; else if (y > AXIS) sel = -1;
    if (x >= view.x0) {
      let t = timeAt(view, x);
      // Close to an edge of the tapped signal means that edge.
      const s = i >= 0 && sigs.get(vars[rows[i].v].id);
      if (s && s.n) {
        const k = changeAt(s, times, t), reach = coarse() ? 14 : 8;
        let best = null;
        for (const q of [k, k + 1]) if (q >= 0 && q < s.n) { const tq = times[s.t[q]], d = Math.abs(xAt(view, tq) - x); if (d <= reach && (!best || d < best.d)) best = { d, t: tq }; }
        if (best) t = best.t;
      }
      cursor = Math.max(start, Math.min(end, Math.round(t)));
    }
    tools(); read(); render();
  }
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    stopGlide();
    const [x] = at(e), unit = e.deltaMode === 1 ? 16 : 1;
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) pan(-(e.deltaX || e.deltaY) * unit);
    else if (x < view.x0) scrollBy(e.deltaY * unit);
    else zoom(x, Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0018)));
  }, { ...o, passive: false });
  canvas.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const mid = (view.x0 + view.x1) / 2;
    const act = {
      ArrowLeft: () => pan(60), ArrowRight: () => pan(-60), ArrowUp: () => pickRow(-1), ArrowDown: () => pickRow(1),
      '+': () => zoom(mid, 1.5), '=': () => zoom(mid, 1.5), '-': () => zoom(mid, 1 / 1.5), 0: () => { fit(); render(); }, f: () => { fit(); render(); },
      n: () => edge(1), p: () => edge(-1), m: () => setMarker(), Delete: () => sel >= 0 && remove(rows[sel].v), Backspace: () => sel >= 0 && remove(rows[sel].v),
    }[e.key];
    if (!act) return;
    e.preventDefault(); act();
  }, o);
  function pickRow(d) {
    if (!rows.length) return;
    sel = Math.max(0, Math.min(rows.length - 1, sel + d));
    const y = tops()[sel];
    if (y < AXIS) scrollBy(y - AXIS); else if (y + rowH(rows[sel]) > h) scrollBy(y + rowH(rows[sel]) - h);
    tools(); render();
  }

  // ---- cursor and marker ----
  function edge(dir) {
    if (sel < 0 && rows.length) sel = 0;
    const s = sel >= 0 && sigs.get(vars[rows[sel].v].id);
    if (!s || !s.n) return;
    const from = cursor === null ? (dir > 0 ? start - 1 : end + 1) : cursor;
    let k = changeAt(s, times, from);
    if (dir > 0) k++; else if (k >= 0 && times[s.t[k]] >= from) k--;
    if (k < 0 || k >= s.n) { ctx.toast(dir > 0 ? 'No later change of this signal.' : 'No earlier change of this signal.'); return; }
    cursor = times[s.t[k]];
    reveal(cursor); tools(); read(); render();
  }
  function setMarker() { if (marker !== null && (cursor === null || marker === cursor)) marker = null; else marker = cursor === null ? Math.round(timeAt(view, (view.x0 + view.x1) / 2)) : cursor; read(); render(); }
  const nav = (label, title, f, html) => { const b = el('button', 'wave-nav', label); if (html) b.append(html); b.title = title; b.setAttribute('aria-label', title); b.onclick = f; return b; };
  function arrow(dir) {
    // An edge with an arrow towards it, drawn here: no icon in the set says this.
    const NS = 'http://www.w3.org/2000/svg', s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2.2'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true');
    p.setAttribute('d', dir > 0 ? 'M20 4v16M3 12h12M10 7l5 5-5 5' : 'M4 4v16M21 12H9M14 7l-5 5 5 5');
    s.append(p);
    return s;
  }
  const readEl = el('div', 'wave-read'), bPrev = nav('', 'Previous change of the selected signal', () => edge(-1), arrow(-1)), bNext = nav('', 'Next change of the selected signal', () => edge(1), arrow(1)), bMark = nav('Marker', 'Put the marker at the cursor', setMarker);
  bar.append(readEl, bPrev, bNext, bMark);
  function read() {
    const part = (color, text, dimText) => { const s = el('span'); if (color) { const i = el('i'); i.style.background = color; s.append(i); } s.append(el('b', '', text)); if (dimText) s.append(' ' + dimText); return s; };
    const out = [];
    const fine = view.spp * sec / 10;
    if (cursor !== null) out.push(part(C.cursor, fmtTime(cursor * sec, Math.min(fine, sec * 1000)))); else out.push(el('span', '', 'Tap a trace to place the cursor'));
    if (marker !== null) {
      out.push(part(C.marker, fmtTime(marker * sec, Math.min(fine, sec * 1000))));
      if (cursor !== null && cursor !== marker) { const d = Math.abs(cursor - marker) * sec; out.push(part('', `Δ ${fmtTime(d, sec)}`, `= ${fmtFreq(1 / d)}`)); }
    }
    readEl.replaceChildren(...out);
    bMark.textContent = marker !== null && (cursor === null || marker === cursor) ? 'Clear' : 'Marker';
  }

  // ---- toolbar ----
  const bSig = ctx.button({ label: 'Signals', icon: 'wave', title: 'Choose signals', pressed: false, onClick: () => panel.toggle() });
  ctx.button({ label: 'Fit', title: 'Show the whole run', onClick: () => { fit(); render(); } });
  ctx.button({ label: '−', title: 'Zoom out', onClick: () => zoom(cursorX(), 1 / 2) });
  ctx.button({ label: '+', title: 'Zoom in', onClick: () => zoom(cursorX(), 2) });
  const bRadix = ctx.button({ label: 'Hex', title: 'Number format of the selected signal', onClick: () => { const k = RADIX.findIndex((x) => x[0] === rows[sel].radix); rows[sel].radix = RADIX[(k + 1) % RADIX.length][0]; tools(); render(); } });
  const bAnalog = ctx.button({ label: 'Analog', title: 'Draw the selected signal as a curve', pressed: false, onClick: () => { rows[sel].analog = !rows[sel].analog; tools(); scrollBy(0); pickRow(0); render(); } });
  const bUp = ctx.button({ label: 'Up', title: 'Move the selected signal up', onClick: () => move(-1) });
  const bDown = ctx.button({ label: 'Down', title: 'Move the selected signal down', onClick: () => move(1) });
  const bRemove = ctx.button({ label: 'Remove', title: 'Take the selected signal off the screen', onClick: () => remove(rows[sel].v) });
  const cursorX = () => { const x = cursor === null ? -1 : xAt(view, cursor); return x >= view.x0 && x <= view.x1 ? x : (view.x0 + view.x1) / 2; };
  function move(d) { const j = sel + d; if (j < 0 || j >= rows.length) return; [rows[sel], rows[j]] = [rows[j], rows[sel]]; sel = j; tools(); render(); }
  function tools() {
    const r = rows[sel], k = r && vars[r.v].kind;
    bRadix.disabled = !r || k !== 'bus';
    bRadix.lastChild.textContent = r && k === 'bus' ? RADIX.find((x) => x[0] === r.radix)[1] : 'Hex';
    bAnalog.disabled = !r || (k !== 'bus' && k !== 'real');
    bAnalog.setAttribute('aria-pressed', String(!!(r && r.analog)));
    bUp.disabled = !r || sel === 0; bDown.disabled = !r || sel === rows.length - 1; bRemove.disabled = !r;
    bPrev.disabled = bNext.disabled = !rows.length;
  }

  // ---- signal picker ----
  const kids = new Map(), own = new Map();
  scopes.forEach((s, i) => { if (!kids.has(s.parent)) kids.set(s.parent, []); kids.get(s.parent).push(i); });
  vars.forEach((v, i) => { if (!own.has(v.scope)) own.set(v.scope, []); own.get(v.scope).push(i); });
  const open = new Set();
  let filter = '', limit = 250;
  const panel = fr.panel('signals', { title: 'Signals', button: bSig, onOpen: fill });
  const clear = el('button', 'chip-small', 'Clear');
  clear.onclick = () => { rows = []; sel = -1; changed(); };
  panel.head.insertBefore(clear, panel.head.lastChild);
  const box = search('Find a signal', (v) => { filter = v.toLowerCase(); limit = 250; fill(); });
  function fill() {
    const shown = new Set(rows.map((r) => r.v)), out = [];
    let more = false;
    const full = () => { if (out.length < limit) return false; more = true; return true; };
    const sig = (i, depth, path) => {
      const v = vars[i], on = shown.has(i), row = el('div', 'chip-row wave-sig' + (on ? ' on' : '')), b = el('button', 'chip-row-main');
      row.style.paddingLeft = `${Math.min(depth, 8) * 14}px`;
      b.setAttribute('role', 'checkbox'); b.setAttribute('aria-checked', String(on));
      b.append(el('span', 'wave-check', '\u2713'), el('span', 'chip-row-name', (path ? scopePath(v.scope) + '.' : '') + v.name + v.range), el('span', 'chip-row-meta', v.type === 'wire' || v.type === 'reg' ? (v.width > 1 ? `${v.width} bit` : '') : v.type));
      b.onclick = () => { if (shown.has(i)) remove(i); else add([i]); };
      row.append(b);
      return row;
    };
    const tree = (s, depth) => {
      if (full()) return;
      const list = own.get(s) || [], sub = kids.get(s) || [], isOpen = open.has(s);
      const row = el('div', 'chip-row'), tw = el('button', 'chip-twist', '\u25b6'), b = el('button', 'chip-row-main');
      row.style.paddingLeft = `${Math.min(depth, 8) * 14}px`;
      const flip = () => { if (open.has(s)) open.delete(s); else open.add(s); fill(); };
      tw.disabled = !list.length && !sub.length;
      tw.setAttribute('aria-expanded', String(isOpen)); tw.setAttribute('aria-label', `Contents of ${scopes[s].name}`);
      tw.onclick = flip; b.onclick = flip;
      b.append(el('span', 'chip-row-name', scopes[s].name), el('span', 'chip-row-meta', scopes[s].type));
      row.append(tw, b);
      if (list.length && list.length <= 64) {
        const all = list.every((i) => shown.has(i)), q = el('button', 'chip-small', all ? 'None' : 'All');
        q.setAttribute('aria-label', `${all ? 'Remove' : 'Add'} all signals of ${scopes[s].name}`);
        q.onclick = () => { if (all) { rows = rows.filter((r) => !list.includes(r.v)); sel = Math.min(sel, rows.length - 1); changed(); } else add(list); };
        row.append(q);
      }
      out.push(row);
      if (!isOpen) return;
      for (const i of list) { if (full()) return; out.push(sig(i, depth + 1)); }
      for (const k of sub) tree(k, depth + 1);
    };
    if (filter) {
      for (let i = 0; i < vars.length && !more; i++) if (vars[i].name.toLowerCase().includes(filter) || (filter.includes('.') && pathOf(i).toLowerCase().includes(filter))) { if (full()) break; out.push(sig(i, 0, true)); }
      if (!out.length) out.push(el('p', 'chip-note', 'No signal has that in its name.'));
    } else {
      for (const i of own.get(-1) || []) { if (full()) break; out.push(sig(i, 0)); }
      for (const s of kids.get(-1) || []) tree(s, 0);
    }
    const t = el('div', 'chip-tree');
    t.append(...out);
    if (more) { const b = el('button', 'chip-small', 'Show more'); b.style.margin = '8px 12px'; b.onclick = () => { limit += 500; fill(); }; t.append(b); }
    const c = panel.content, top = c.scrollTop, focus = document.activeElement === box;
    c.replaceChildren(box, t);
    if (focus) box.focus();
    c.scrollTop = top;
  }
  function changed() {
    empty.hidden = rows.length > 0;
    if (panel.isOpen()) fill();
    scrollBy(0); tools(); render();
  }

  // ---- start ----
  const byPath = new Map();
  if (saved.rows) {
    const want = new Set(saved.rows.map((r) => r.path));
    vars.forEach((_, i) => { const p = pathOf(i); if (want.has(p) && !byPath.has(p)) byPath.set(p, i); });
    const kept = saved.rows.filter((r) => byPath.has(r.path));
    rows = kept.map((r) => makeRow(byPath.get(r.path), r));
    const lost = saved.rows.length - rows.length;
    if (lost) ctx.toast(`${lost} signal${lost === 1 ? ' is' : 's are'} no longer in the file.`);
    sel = kept.indexOf(saved.rows[saved.sel]); cursor = saved.cursor !== null ? Math.min(end, Math.max(start, saved.cursor)) : null; marker = saved.marker !== null ? Math.min(end, Math.max(start, saved.marker)) : null;
    fitted = saved.fitted; scroll = saved.scroll || 0;
    for (const p of saved.open || []) { const i = scopes.findIndex((_, k) => scopePath(k) === p); if (i >= 0) open.add(i); }
  }
  if (!saved.rows) {
    rows = defaultSignals(scopes, vars).map((v) => makeRow(v));
    if (rows.length) sel = 0;
    for (let s = kids.get(-1); s && s.length === 1; s = kids.get(s[0])) { open.add(s[0]); if ((own.get(s[0]) || []).length) break; }
  }
  need();
  if (saved.rows && !fitted) { view.x0 = 0; view.x1 = 1; view.spp = saved.spp * saved.width; view.t0 = saved.t0; }
  resize();
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  const mo = new MutationObserver(() => { theme(); read(); render(); });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  read(); tools(); changed();
  if (saved.panel || (!ctx.state && fr.wide())) panel.open();
  ctx.status([`${vars.length.toLocaleString('en-US')} signal${vars.length === 1 ? '' : 's'} · ${fmtTime((W.end - W.start) * sec, 0)}`, ...W.notes].join(' · '));

  return {
    dispose() { dead = true; ac.abort(); stopGlide(); cancelAnimationFrame(raf); ro.disconnect(); mo.disconnect(); ctx.signal.removeEventListener('abort', kill); kill(); sigs.clear(); body.classList.remove('chip-stack', 'chip-low'); fr.root.remove(); },
    state: () => ({ rows: rows.map((r) => ({ path: pathOf(r.v), radix: r.radix, analog: r.analog })), sel, cursor, marker, fitted, t0: view.t0, spp: view.spp, width: traceW(), scroll, panel: fr.current(), open: [...open].slice(0, 300).map(scopePath) }),
    snapshot: () => { paint(); return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('No picture'))), 'image/png')); },
    context() {
      const f = (t) => fmtTime(t * sec, view.spp * sec), out = [`waveforms ${f(Math.max(start, view.t0))} to ${f(Math.min(end, timeAt(view, view.x1)))}`];
      const ys = tops(), vis = rows.filter((r, i) => ys[i] + rowH(r) > AXIS && ys[i] < h).slice(0, 24);
      if (cursor !== null) out.push(`cursor at ${f(cursor)}: ${vis.map((r) => `${pathOf(r.v)}=${(valueAt(r, cursor) || { text: '?' }).text}`).join(', ')}`);
      else out.push(`signals ${vis.map((r) => pathOf(r.v)).join(', ')}`);
      if (marker !== null) { out.push(`marker at ${f(marker)}`); if (cursor !== null && cursor !== marker) out.push(`delta ${fmtTime(Math.abs(cursor - marker) * sec, sec)}`); }
      if (sel >= 0 && rows[sel]) out.push(`selected ${pathOf(rows[sel].v)}`);
      return out.join('; ');
    },
  };
}
