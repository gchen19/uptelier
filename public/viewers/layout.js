// Chip layout: GDSII, OASIS, LEF and DEF. The worker (layout-worker.js) holds
// the shapes and draws; this file shows its pictures, moves them under the
// fingers while the next one is made, and runs the controls.
import { PanZoom } from './panzoom.js';
import { frame, search, el } from './chip-panel.js';
import { bitsOf } from './layout-raster.js';
import { readable, hex } from './layout-style.js';
import { createErrors, pickLayout, pickReports } from './layout-errors.js';

const MAX_LEF = 30 * 1024 * 1024;

// chip.gds.gz is a layout too: 'gds'.
const extOf = (name) => (/\.([^.]+?)(?:\.gz)?$/i.exec(name) || ['', ''])[1].toLowerCase();

// The files next to a layout that explain it: KLayout colours, cell libraries,
// and what a rule check found. name: the layout, when the open file is a report.
export async function findSiblings(ctx, list, name = ctx.name) {
  const stem = name.replace(/\.gz$/i, '').replace(/\.[^.]*$/, '').toLowerCase();
  const ext = extOf(ctx.name);
  const named = (ext) => list.filter((f) => f.name.toLowerCase().endsWith(ext) && f.name !== name);
  const lyps = named('.lyp');
  const lyp = lyps.find((f) => f.name.toLowerCase().startsWith(stem)) || (lyps.length === 1 ? lyps[0] : null);
  let lefs = [];
  if (ext === 'def') {
    // Technology first: it defines the layers in process order.
    lefs = [...named('.tlef'), ...named('.lef')].sort((a, b) => /tech|\.tlef$/i.test(b.name) - /tech|\.tlef$/i.test(a.name));
    let sum = 0;
    lefs = lefs.filter((f) => (sum += f.size || 0) <= MAX_LEF).slice(0, 24);
  }
  return {
    lyp: lyp && await ctx.sibling(lyp.name), lypName: lyp && lyp.name,
    lefs: (await Promise.all(lefs.map((f) => ctx.sibling(f.name)))).filter(Boolean),
    reports: /^(gds|gdsii|gds2|oas|oasis)$/.test(ext) ? pickReports(list, name) : [],
  };
}

// LibreLane keeps each step in a folder of its own, and there a state_in.json
// with the files the step was given: 65-klayout-drc/reports/drc.lyrdb is about
// 57-magic-streamout/chip.gds.
export const stateOf = (text) => JSON.parse(text.replace(/([:[,]\s*)(?:-?Infinity|NaN)(?=\s*[,}\]])/g, '$1null')); // as Python writes it
async function fromRun(ctx, list) {
  for (const up of list.some((f) => f.name === 'state_in.json') ? [''] : ['../']) {
    const b = await ctx.sibling(`${up}state_in.json`);
    if (!b) continue;
    let state = null;
    try { state = stateOf(new TextDecoder().decode(b)); } catch (_) { continue; }
    const p = state && [state.gds, state.mag_gds, state.klayout_gds].find((v) => typeof v === 'string');
    const parts = p ? p.split(/[\\/]+/) : [];
    for (let i = 0; i < parts.length - 1; i++) {
      const bytes = /^\d+-/.test(parts[i]) && !parts.includes('..') && await ctx.sibling(`${up}../${parts.slice(i).join('/')}`);
      if (bytes) return { name: parts[parts.length - 1], bytes };
    }
  }
  return null;
}

export async function mount(body, ctx) {
  await Promise.all([ctx.css('chip.css'), ctx.css('layout.css')]);
  let list = [];
  try { list = await ctx.siblings(); } catch (_) { /* no listing: do without */ }
  let bytes = await ctx.bytes();
  if (ctx.signal.aborted) throw new DOMException('closed', 'AbortError');

  const worker = new Worker(new URL('./layout-worker.js', import.meta.url), { type: 'module' });
  const kill = () => worker.terminate();
  ctx.signal.addEventListener('abort', kill);
  let asked = 0;
  const waiting = new Map();
  const ask = (m) => new Promise((resolve) => { m.id = ++asked; waiting.set(m.id, (a) => resolve(a.value)); worker.postMessage(m); });
  const readReport = (b) => new Promise((resolve, reject) => { const id = ++asked; waiting.set(id, (a) => (a.value ? resolve(a.value) : reject(Object.assign(new Error(a.error), { useSource: true })))); worker.postMessage({ type: 'report', id, bytes: b }, [b]); });
  let onPixels = null, report = null, sib = null, layoutName = ctx.name;

  const info = await new Promise((resolve, reject) => {
    ctx.signal.addEventListener('abort', () => reject(new DOMException('closed', 'AbortError')));
    worker.onerror = (e) => { e.preventDefault(); reject(new Error(e.message ? `The layout reader stopped: ${e.message}` : 'The layout reader could not start.')); };
    worker.onmessage = ({ data: m }) => {
      if (m.type === 'progress') ctx.status(`Reading the layout… ${Math.round(m.f * 100)}%`);
      else if (m.type === 'loaded') resolve(m);
      else if (m.type === 'error') reject(Object.assign(new Error(m.message), { useSource: m.useSource }));
      else if (m.type === 'pixels' || m.type === 'failed') { if (onPixels) onPixels(m); } else if (m.type === 'answer') { const f = waiting.get(m.id); waiting.delete(m.id); if (f) f(m); }
    };
    (async () => {
      let ext = extOf(ctx.name);
      if (ext === 'lyrdb') { // a rule-check report: shown on the layout it is about
        report = await readReport(bytes);
        layoutName = pickLayout(list, ctx.name, report.original);
        bytes = layoutName ? await ctx.sibling(layoutName) : null;
        // Reports are often kept in a folder of their own.
        const named = report.original.split(/[\\/]/).pop();
        if (!bytes && /\.(gds|gdsii|gds2|oas|oasis)$/i.test(named)) { layoutName = named; bytes = await ctx.sibling('../' + named); }
        if (!bytes) {
          const it = await fromRun(ctx, list);
          if (it) ({ name: layoutName, bytes } = it);
        }
        if (!bytes) { layoutName = ''; bytes = new ArrayBuffer(0); }
        ext = layoutName ? layoutName.split('.').pop().toLowerCase() : 'none';
      }
      sib = await findSiblings(ctx, list, layoutName || ctx.name);
      if (ctx.signal.aborted) return;
      const { lyp, lefs } = sib;
      worker.postMessage({ type: 'load', bytes, ext, lyp, lefs, name: report && report.top }, [bytes, ...(lyp ? [lyp] : []), ...lefs]);
    })().catch(reject);
  }).catch((e) => { kill(); ctx.status(''); throw e; });
  worker.onerror = (e) => { e.preventDefault(); ctx.toast('Drawing failed: the layout may be too large for this device.'); };

  const { cells, layers, um } = info;
  const saved = ctx.state || {};
  const fr = frame(body);
  const layoutClass = () => {
    body.classList.toggle('chip-stack', body.clientWidth < 700 && body.clientHeight > body.clientWidth * 0.8);
    body.classList.toggle('chip-low', body.clientHeight < 460);
  };
  layoutClass();

  // ---- state ----
  let root = info.tops[0];
  const cellNamed = (n) => cells.findIndex((c) => c && c.name === n);
  if (report && cellNamed(report.top) >= 0) root = cellNamed(report.top);
  if (saved.cell) { const i = cells.findIndex((c) => c && c.name === saved.cell); if (i >= 0) root = i; }
  const key = (l) => (l.text ? l.name : `${l.layer}/${l.datatype}`);
  const hidden = new Set(saved.hidden || layers.filter((l) => !l.visible).map(key));
  const visible = new Uint8Array(layers.length);
  const setVisible = () => layers.forEach((l, i) => { visible[i] = hidden.has(key(l)) ? 0 : 1; });
  setVisible();
  let counts = new Map(); // shapes per layer below the root
  let showLabels = saved.labels !== false;
  let showCells = saved.cells !== undefined ? saved.cells : false;
  let selection = null; // { list, at, x, y }
  let ruler = null; // null | [[x, y], [x, y]?]
  let measuring = false;

  // ---- the picture ----
  let bg = '#12100e', ink = '#efe9e1', dim = '#b3a99b', card = '#1c1917', accent = '#ff8a4c', mark = '#ff5a5f';
  let order = [];
  const colors = [];
  function theme() {
    const s = getComputedStyle(body), get = (n, d) => { const v = s.getPropertyValue(n).trim(); return /^#[0-9a-f]{6}$/i.test(v) ? v : d; };
    bg = get('--bg', bg); ink = get('--text', ink); dim = get('--text-dim', dim); card = get('--surface', card); accent = get('--accent-hub', accent); mark = readable('#ff4d55', bg, 4);
    layers.forEach((l, i) => { colors[i] = readable(l.color, bg, 3); });
    order = layers.map((l, li) => ({ li, color: hex(colors[li]), frame: l.frame && hex(readable(l.frame, bg, 3)), pattern: l.pattern, rank: l.rank })).sort((a, b) => a.rank - b.rank);
  }
  theme();

  let shot = null, whole = null; // { canvas, view, k }: the last picture, and one of everything
  let notes = { labels: [], cells: [] };
  let busy = false, dirty = false, slow = false, viewId = 0, settle = 0, lastView = '';
  const boxOf = (i) => (cells[i] && cells[i].box) || (!layoutName && errors && errors.extent()) || [0, 0, 1000, 1000];
  let errors = null; // the rule check, when there is one
  const pz = new PanZoom(fr.main, { draw: paint, bounds: boxOf(root), onTap: tap });
  pz.canvas.setAttribute('aria-label', `Layout of ${ctx.name}`);

  function request(fast) {
    const v = pz.view();
    const dpr = Math.min(v.dpr, 2);
    let k = Math.min(dpr, Math.sqrt(budget / (v.width * v.height)));
    if (fast) k = Math.min(k, dpr / 2);
    busy = true; dirty = false;
    worker.postMessage({
      type: 'view', id: ++viewId, root, view: { scale: v.scale, tx: v.tx, ty: v.ty }, w: v.width, h: v.height, k,
      visible, order: order.filter((o) => visible[o.li]), bg, labels: showLabels, cells: showCells, fast,
    });
  }
  // Ask for a picture of the view on screen, one at a time; while the fingers
  // move and the design is slow to draw, at half the resolution.
  function refresh() {
    if (busy) dirty = true; else start();
  }
  // Every rough picture is followed by a sharp one, however long it took itself.
  function start() {
    request(slow);
    clearTimeout(settle);
    if (slow) settle = setTimeout(function sharpen() { if (busy) settle = setTimeout(sharpen, 60); else request(false); }, 180);
  }
  let budget = 2.6e6, warned = '';
  const warn = (t) => { if (warned !== t) { warned = t; ctx.toast(t); } };
  onPixels = (m) => {
    if (m.type === 'failed') {
      busy = false;
      if (budget > 2e5) { budget /= 4; request(slow); } else warn('This view needs more memory than the device has. Switch some layers off.');
      return;
    }
    if (m.cut) warn('Too much to draw here: some of it is left out. Zoom in, or switch layers off.');
    const c = document.createElement('canvas');
    c.width = m.w; c.height = m.h;
    c.getContext('2d').putImageData(new ImageData(m.px, m.w, m.h), 0, 0);
    if (m.id === viewId) {
      shot = { canvas: c, view: m.view, k: m.k };
      notes = m.notes;
      if (pz.fitted && !m.partial) whole = shot;
      if (!m.partial) slow = m.ms / (m.k * m.k) * Math.min(4, (window.devicePixelRatio || 1) ** 2) > 220;
    }
    if (!m.partial) busy = false;
    // The view has moved on: a half-finished picture of the old one is enough.
    if (dirty) start();
    pz.render();
  };

  function paint(g, v) {
    const sig = `${v.scale},${v.tx},${v.ty},${v.width},${v.height}`;
    if (sig !== lastView) { lastView = sig; refresh(); }
    g.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
    g.fillStyle = bg;
    g.fillRect(0, 0, v.width, v.height);
    for (const s of [whole, shot]) {
      if (!s || (s === whole && s === shot)) continue;
      blit(g, v, s);
    }
    if (shot && shot === whole) blit(g, v, shot);
    drawCells(g, v);
    drawLabels(g, v);
    if (errors) errors.draw(g, v, selectedError(), { bg, mark, ink });
    drawSelection(g, v);
    drawRuler(g, v);
    drawScale(g, v);
  }
  function blit(g, v, s) {
    const r = v.scale / s.view.scale, x = v.tx - s.view.tx * r, y = v.ty - s.view.ty * r;
    g.imageSmoothingEnabled = r < 1.01 / s.k || Math.abs(r - 1) > 1e-6;
    g.drawImage(s.canvas, x, y, s.canvas.width / s.k * r, s.canvas.height / s.k * r);
  }
  const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro", system-ui, sans-serif';
  // Text that stays legible on top of any pattern.
  function tag(g, x, y, text, { color = ink, size = 11, center = false, box = false, bold = false } = {}) {
    g.font = `${bold ? 600 : 500} ${size}px ${FONT}`;
    const w = g.measureText(text).width;
    if (center) x -= w / 2;
    if (box) { g.fillStyle = card; g.globalAlpha = 0.92; g.beginPath(); round(g, x - 6, y - size - 3, w + 12, size + 10, 5); g.fill(); g.globalAlpha = 1; } else { g.lineWidth = 3; g.lineJoin = 'round'; g.strokeStyle = bg; g.globalAlpha = 0.85; g.strokeText(text, x, y); g.globalAlpha = 1; }
    g.fillStyle = color;
    g.fillText(text, x, y);
    return w;
  }
  function round(g, x, y, w, h, r) { g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
  const clipText = (s, n) => (s.length > n ? s.slice(0, Math.max(1, n - 1)) + '…' : s);

  let names = []; // where the cell names went, so the labels keep clear of them
  function drawCells(g, v) {
    names = [];
    if (!showCells) return;
    g.lineWidth = 1;
    for (const c of notes.cells) {
      const [x0, y1] = v.toScreen(c.box[0], c.box[1]), [x1, y0] = v.toScreen(c.box[2], c.box[3]);
      if (x1 < 0 || y1 < 0 || x0 > v.width || y0 > v.height) continue;
      g.strokeStyle = dim; g.globalAlpha = c.depth === 1 ? 0.45 : 0.22;
      g.strokeRect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.round(x1 - x0), Math.round(y1 - y0));
      g.globalAlpha = 1;
      const wide = x1 - x0, high = y1 - y0;
      if (wide < 48 || high < 20) continue;
      const name = c.inst || c.name, fit = Math.floor((wide - 6) / 6);
      if (fit < 5) continue;
      const cx = Math.max(x0, 0) + (Math.min(x1, v.width) - Math.max(x0, 0)) / 2, two = c.inst && high > 34;
      const cy = Math.max(y0, 0) + (Math.min(y1, v.height) - Math.max(y0, 0)) / 2 + 4 - (two ? 7 : 0);
      const tw = tag(g, cx, cy, clipText(name, fit), { center: true, color: ink });
      names.push([cx - tw / 2, cy - 4, tw]);
      if (two) tag(g, cx, cy + 14, clipText(c.name, fit), { center: true, color: dim, size: 10 });
    }
  }
  function drawLabels(g, v) {
    if (!showLabels) return;
    // First come, first served, so names never pile up.
    const used = names.slice();
    g.font = `500 11px ${FONT}`;
    for (const t of notes.labels) {
      if (!visible[t.li]) continue;
      const [x, y] = v.toScreen(t.x, t.y);
      if (x < -40 || y < 0 || x > v.width || y > v.height + 10) continue;
      const s = clipText(t.text, 28), w = g.measureText(s).width + 14;
      // Pins on the right edge of a chip have their name on the other side.
      const left = x + w - 9 > v.width && x - w > 0 ? x - w : x;
      if (used.some((r) => left < r[0] + r[2] && left + w > r[0] && Math.abs(y - r[1]) < 15)) continue;
      used.push([left, y, w]);
      if (used.length > 220) break;
      g.fillStyle = colors[t.li];
      g.fillRect(x - 1.5, y - 1.5, 3, 3);
      tag(g, left + (left < x ? 9 : 5), y + 4, s, { color: readable(layers[t.li].color, bg, 4) });
    }
  }
  function drawSelection(g, v) {
    const s = selection && selection.list[selection.at];
    if (!s || s.err !== undefined) return;
    g.beginPath();
    for (let i = 0; i < s.xy.length; i += 2) { const [x, y] = v.toScreen(s.xy[i], s.xy[i + 1]); if (i) g.lineTo(x, y); else g.moveTo(x, y); }
    if (s.kind !== 'line') { g.closePath(); g.fillStyle = accent; g.globalAlpha = 0.22; g.fill(); g.globalAlpha = 1; }
    g.lineJoin = 'round';
    g.lineWidth = 4; g.strokeStyle = bg; g.stroke();
    g.lineWidth = 2; g.strokeStyle = accent; g.stroke();
  }
  function drawRuler(g, v) {
    if (!ruler) return;
    const p = ruler.map((q) => v.toScreen(q[0], q[1]));
    const cross = ([x, y]) => { g.moveTo(x - 9, y); g.lineTo(x + 9, y); g.moveTo(x, y - 9); g.lineTo(x, y + 9); };
    for (const [w, c] of [[4, bg], [1.75, accent]]) {
      g.beginPath(); p.forEach(cross);
      if (p[1]) { g.moveTo(...p[0]); g.lineTo(...p[1]); }
      g.lineWidth = w; g.strokeStyle = c; g.stroke();
    }
    if (!p[1]) return;
    const dx = Math.abs(ruler[1][0] - ruler[0][0]) * um, dy = Math.abs(ruler[1][1] - ruler[0][1]) * um;
    const straight = dx < um / 2 || dy < um / 2;
    const x = Math.max(70, Math.min(v.width - 70, (p[0][0] + p[1][0]) / 2)), y = Math.max(40, Math.min(v.height - 30, (p[0][1] + p[1][1]) / 2 - 10));
    tag(g, x, y, len(Math.hypot(dx, dy)), { center: true, box: true, size: 13, bold: true });
    if (!straight) tag(g, x, y + 24, `Δx ${len(dx)}  Δy ${len(dy)}`, { center: true, box: true });
  }
  function drawScale(g, v) {
    const per = um / v.scale; // µm per pixel
    let t = 10 ** Math.floor(Math.log10(per * 110));
    for (const k of [5, 2]) if (t * k / per <= 110) { t *= k; break; }
    const w = t / per, x = v.width - 14 - w, y = 20;
    g.fillStyle = card; g.globalAlpha = 0.85; g.beginPath(); round(g, x - 8, 6, w + 16, 36, 6); g.fill();
    g.lineWidth = 4; g.strokeStyle = bg; g.globalAlpha = 0.8;
    const p = () => { g.beginPath(); g.moveTo(x, y - 5); g.lineTo(x, y); g.lineTo(x + w, y); g.lineTo(x + w, y - 5); g.stroke(); };
    p(); g.globalAlpha = 1; g.lineWidth = 1.5; g.strokeStyle = ink; p();
    tag(g, x + w / 2, y + 14, t >= 1000 ? `${t / 1000} mm` : t >= 1 ? `${t} µm` : `${+(t * 1000).toPrecision(3)} nm`, { center: true });
  }

  // Micrometres with the digits the grid can resolve.
  const digits = Math.max(0, Math.min(5, Math.ceil(-Math.log10(um) - 1e-9)));
  function num(v) { return v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: digits }); }
  function len(v) { return v >= 10000 ? `${(v / 1000).toLocaleString('en-US', { maximumFractionDigits: 4 })} mm` : `${num(v)} µm`; }
  const big = (n) => (n >= 1e15 ? n.toExponential(1).replace(/e\+?/, ' × 10^') : n >= 1e9 ? (n / 1e9).toFixed(1) + ' G' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' M' : n >= 10000 ? Math.round(n / 1000) + ' k' : String(Math.round(n)));

  // ---- taps ----
  const cardEl = el('div', 'lay-card');
  cardEl.hidden = true;
  fr.main.appendChild(cardEl);
  async function tap([x, y], [sx, sy]) {
    const coarse = matchMedia('(pointer: coarse)').matches;
    if (measuring) {
      const s = await ask({ type: 'snap', root, visible, x, y, tol: (coarse ? 18 : 9) / pz.scale });
      const p = s ? [s.x, s.y] : [Math.round(x), Math.round(y)];
      ruler = !ruler || ruler.length === 2 ? [p] : [ruler[0], p];
      pz.render(); say();
      return;
    }
    // Tapping the same place again goes to the next shape underneath.
    if (selection && Math.hypot(selection.sx - sx, selection.sy - sy) < 12 && selection.scale === pz.scale && selection.list.length > 1) {
      selection.at = (selection.at + 1) % selection.list.length;
      showCard(); pz.render();
      return;
    }
    // A marked error comes before the shapes it is about.
    const found = errors ? errors.hit(x, y, (coarse ? 12 : 5) / pz.scale).map((err) => ({ err })) : [];
    const list = [...found, ...await ask({ type: 'pick', root, visible, x, y, tol: (coarse ? 5 : 2) / pz.scale }) || []];
    selection = list.length ? { list, at: 0, sx, sy, scale: pz.scale } : null;
    showCard(); pz.render();
  }
  function showCard() {
    const s = selection && selection.list[selection.at];
    cardEl.hidden = !s;
    noteEl.hidden = notesClosed || !!s;
    if (errors) errors.follow(selectedError());
    if (!s) return;
    if (s.err !== undefined) { showError(s.err); return; }
    const l = layers[s.li];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < s.xy.length; i += 2) { x0 = Math.min(x0, s.xy[i]); x1 = Math.max(x1, s.xy[i]); y0 = Math.min(y0, s.xy[i + 1]); y1 = Math.max(y1, s.xy[i + 1]); }
    const h = el('h4'), name = el('span', '', l.name), x = el('button', 'chip-x', '\u00d7');
    h.append(swatch(s.li), name);
    if (!l.text && l.name !== key(l)) h.append(el('span', 'lay-num', key(l)));
    x.setAttribute('aria-label', 'Close');
    x.onclick = () => { selection = null; showCard(); pz.render(); };
    const size = el('div', 'lay-size', `${num((x1 - x0) * um)} × ${num((y1 - y0) * um)} µm${s.kind === 'box' ? '' : s.kind === 'line' ? ' (line without width)' : `, ${s.xy.length / 2} corners`}`);
    const at = el('div', 'dim lay-size', `${s.area ? `area ${num(s.area * um * um)} µm² · ` : ''}at ${num(x0 * um)}, ${num(y0 * um)}`);
    const where = [s.inst, ...s.path.slice(-3)].filter(Boolean);
    const acts = el('div', 'lay-acts');
    const act = (t, f) => { const b = el('button', 'chip-small', t); b.onclick = f; acts.append(b); };
    if (selection.list.length > 1) act(`Next (${selection.at + 1} of ${selection.list.length})`, () => { selection.at = (selection.at + 1) % selection.list.length; showCard(); pz.render(); });
    act('Only this layer', () => { solo(s.li); });
    act('Hide layer', () => { toggleLayer(s.li, false); selection = null; showCard(); });
    cardEl.replaceChildren(h, x, size, at, ...(where.length ? [el('div', 'dim', `in ${where.join(' › ')}`)] : []), acts);
  }

  // ---- what a rule check found ----
  function selectedError() { const s = selection && selection.list[selection.at]; return s && s.err !== undefined ? s.err : -1; }
  function showError(i) {
    const a = errors.about(i), h = el('h4'), x = el('button', 'chip-x', '\u00d7'), acts = el('div', 'lay-acts');
    h.append(el('span', 'lay-err'), el('span', '', a.rule));
    x.setAttribute('aria-label', 'Close');
    x.onclick = () => { selection = null; showCard(); pz.render(); };
    const act = (t, f) => { const b = el('button', 'chip-small', t); b.onclick = f; acts.append(b); };
    if (a.of > 1) { act('Previous', () => goError(errors.step(i, -1))); act('Next', () => goError(errors.step(i, 1))); acts.append(el('span', 'dim lay-size', `${a.n.toLocaleString('en-US')} of ${a.of.toLocaleString('en-US')}`)); }
    const lines = [a.description && el('div', '', a.description), el('div', 'dim lay-size', [a.measure, a.spot && `at ${a.spot}`, a.waived && 'waived'].filter(Boolean).join(' · ')),
      a.cell && el('div', 'dim', `in cell ${a.cell}, so in every copy of it`), a.words.length && el('div', 'dim', a.words.slice(0, 4).join(' · '))];
    cardEl.replaceChildren(h, x, ...lines.filter(Boolean), acts);
  }
  // Show one error: large enough to see what is wrong, above its card.
  async function goError(i) {
    if (!errors.boxOf(i)) {
      const k = cellNamed(errors.home(i));
      if (k >= 0 && k !== root) await setRoot(k);
    }
    selection = { list: [{ err: i }], at: 0, sx: -1e6, sy: -1e6, scale: 0 };
    errors.openRule(i);
    showCard();
    const b = errors.boxOf(i);
    if (!b) { pz.render(); return; }
    const r = Math.max((b[2] - b[0]) * 1.25, (b[3] - b[1]) * 1.25, 250), cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
    const free = 1 - Math.min(0.6, cardEl.offsetHeight / (fr.main.clientHeight || 1));
    pz.show([cx - r, cy - r, cx + r, cy + r], Math.max(0.35, free));
    pz.panBy(0, -cardEl.offsetHeight / 2);
  }

  // ---- layers ----
  function swatch(li) {
    const c = el('canvas', 'chip-swatch'), W = 26, H = 18;
    c.width = W * 2; c.height = H * 2;
    const g = c.getContext('2d'), l = layers[li];
    g.scale(2, 2);
    g.fillStyle = colors[li];
    const bits = bitsOf(l.pattern);
    if (bits) {
      g.globalAlpha = 0.2; g.fillRect(0, 0, W, H); g.globalAlpha = 0.85;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (bits[y % bits.length] & (1 << (x & 31))) g.fillRect(x, y, 1, 1);
    }
    g.globalAlpha = 1; g.strokeStyle = l.frame ? readable(l.frame, bg, 3) : colors[li]; g.lineWidth = 1.5; g.strokeRect(0.75, 0.75, W - 1.5, H - 1.5);
    return c;
  }
  function changed() { setVisible(); if (whole !== shot) whole = null; if (layerPanel.isOpen()) fillLayers(); refresh(); pz.render(); }
  function toggleLayer(li, on) { const k = key(layers[li]); if (on === undefined ? hidden.has(k) : on) hidden.delete(k); else hidden.add(k); changed(); }
  const present = () => layers.map((l, i) => i).filter((i) => counts.has(i));
  function solo(li) {
    const alone = present().every((i) => (i === li) === !hidden.has(key(layers[i])));
    hidden.clear();
    if (!alone) for (let i = 0; i < layers.length; i++) if (i !== li) hidden.add(key(layers[i]));
    changed();
  }
  let layerFilter = '';
  const bLayers = ctx.button({ label: 'Layers', icon: 'layers', title: 'Layers', pressed: false, onClick: () => layerPanel.toggle() });
  const layerPanel = fr.panel('layers', { title: 'Layers', button: bLayers, onOpen: fillLayers });
  const all = el('button', 'chip-small', 'All'), none = el('button', 'chip-small', 'None');
  all.onclick = () => { hidden.clear(); changed(); };
  none.onclick = () => { layers.forEach((l) => hidden.add(key(l))); changed(); };
  layerPanel.head.insertBefore(all, layerPanel.head.lastChild);
  layerPanel.head.insertBefore(none, layerPanel.head.lastChild);
  function fillLayers() {
    const c = layerPanel.content, top = c.scrollTop;
    const ids = present().sort((a, b) => layers[b].rank - layers[a].rank);
    const rows = [];
    for (const i of ids) {
      const l = layers[i];
      if (layerFilter && !(`${l.name} ${key(l)}`).toLowerCase().includes(layerFilter)) continue;
      const row = el('div', 'chip-row' + (visible[i] ? '' : ' off')), b = el('button', 'chip-row-main'), s = el('button', 'chip-small', 'Only');
      b.setAttribute('aria-pressed', String(!!visible[i]));
      b.append(swatch(i), el('span', 'chip-row-name', l.name), el('span', 'chip-row-meta', `${l.text || l.name === key(l) ? '' : key(l) + ' · '}${counts.get(i) ? big(counts.get(i)) : 'text'}`));
      b.onclick = () => toggleLayer(i);
      s.setAttribute('aria-label', `Show only ${l.name}`);
      s.onclick = () => solo(i);
      row.append(b, s);
      rows.push(row);
    }
    const parts = [];
    if (ids.length > 14 || layerFilter) { if (!fillLayers.box) fillLayers.box = search('Find a layer', (v) => { layerFilter = v.toLowerCase(); fillLayers(); }); parts.push(fillLayers.box); }
    const focus = document.activeElement === fillLayers.box;
    c.replaceChildren(...parts, ...rows, el('p', 'chip-note', sib.lyp ? `Names and colours from ${sib.lypName}.` : info.pdk ? `Names: ${info.pdk} process.` : info.kind ? '' : 'Put a KLayout .lyp file next to this one to get layer names.'));
    if (focus) fillLayers.box.focus();
    c.scrollTop = top;
  }

  // ---- cells ----
  let cellFilter = '';
  const open = new Set(saved.open || []);
  const kids = new Map();
  const bCells = ctx.button({ label: 'Cells', icon: 'cube', title: 'Cells', pressed: false, onClick: () => cellPanel.toggle() });
  const cellPanel = fr.panel('cells', { title: 'Cells', button: bCells, onOpen: fillCells });
  const sizeOf = (c) => (c.size ? c.size.map((v) => short(v * um)).join(' × ') : c.box ? `${c.loose ? '≈ ' : ''}${short((c.box[2] - c.box[0]) * um)} × ${short((c.box[3] - c.box[1]) * um)}` : 'empty');
  const short = (v) => +v.toPrecision(4) >= 1000 ? `${+(v / 1000).toPrecision(3)} mm` : String(+v.toPrecision(3));
  let cellLimit = 200, cellTurn = 0;
  async function fillCells() {
    const c = cellPanel.content;
    if (!fillCells.box) { fillCells.box = search('Find a cell', (v) => { cellFilter = v.toLowerCase(); cellLimit = 200; fillCells(); }); }
    const rows = [], turn = ++cellTurn;
    let more = false;
    const add = (i, depth, copies, path) => {
      if (rows.length >= cellLimit) { more = true; return false; }
      const cell = cells[i], id = path + '/' + cell.name;
      const row = el('div', 'chip-row' + (i === root ? ' on' : ''));
      row.style.paddingLeft = `${Math.min(depth, 8) * 14}px`;
      const tw = el('button', 'chip-twist', '\u25b6');
      const expand = !cellFilter && cell.kids;
      tw.disabled = !expand;
      tw.setAttribute('aria-label', `Cells in ${cell.name}`);
      tw.setAttribute('aria-expanded', String(expand && open.has(id)));
      tw.onclick = () => { if (open.has(id)) open.delete(id); else open.add(id); fillCells(); };
      const b = el('button', 'chip-row-main'), extra = info.info && Object.hasOwn(info.info, cell.name) && info.info[cell.name];
      b.append(el('span', 'chip-row-name', cell.name), el('span', 'chip-row-meta', `${copies > 1 ? `×${big(copies)} · ` : ''}${extra ? extra + ' · ' : ''}${sizeOf(cell)}`));
      b.onclick = () => setRoot(i);
      row.append(tw, b);
      rows.push(row);
      return expand && open.has(id) ? id : false;
    };
    const down = async (list, depth, path) => {
      for (const [i, n] of list) {
        if (more) return;
        const id = add(i, depth, n, path);
        if (!id) continue;
        if (!kids.has(i)) kids.set(i, await ask({ type: 'children', cell: i }) || []);
        await down(kids.get(i), depth + 1, id);
      }
    };
    if (cellFilter) { const hit = []; cells.forEach((q, i) => { if (q && q.name.toLowerCase().includes(cellFilter)) hit.push([i, 1]); }); await down(hit, 0, ''); if (!hit.length) rows.push(el('p', 'chip-note', 'No cell has that in its name.')); } else {
      if (info.tops.length === 1 && !fillCells.once) { fillCells.once = true; open.add('/' + cells[info.tops[0]].name); }
      await down(info.tops.map((i) => [i, 1]), 0, '');
    }
    if (turn !== cellTurn) return; // asked again while the worker was answering
    const tree = el('div', 'chip-tree');
    tree.append(...rows);
    if (more) { const b = el('button', 'chip-small', 'Show more'); b.style.margin = '8px 12px'; b.onclick = () => { cellLimit += 400; fillCells(); }; tree.append(b); }
    const focus = document.activeElement === fillCells.box, top = c.scrollTop;
    c.replaceChildren(fillCells.box, tree);
    if (focus) fillCells.box.focus();
    c.scrollTop = top;
  }
  async function setRoot(i, first) {
    root = i;
    if (errors) errors.place(cells[i].name);
    selection = null; showCard(); ruler = null; whole = null;
    if (!first) shot = null;
    notes = { labels: [], cells: [] };
    // As far as a view 20 grid steps wide: nothing is smaller than one step.
    const b = boxOf(i);
    pz.maxZoom = Math.max(4, Math.max(b[2] - b[0], b[3] - b[1]) / 20);
    pz.setBounds(b, !first);
    lastView = '';
    pz.render();
    say();
    counts = new Map(await ask({ type: 'counts', root: i }));
    // Layers that hold only text count too: their labels can be switched off.
    layers.forEach((l, li) => { if (!counts.has(li) && l.name.includes('label')) counts.set(li, 0); });
    if (layerPanel.isOpen()) fillLayers();
    if (cellPanel.isOpen()) fillCells();
    if (errors) errors.fill();
  }

  // ---- the rest of the toolbar ----
  if (report || sib.reports.length) {
    errors = createErrors({
      ctx, fr, pz, um, num, reports: report ? [ctx.name] : sib.reports, show: goError, selected: selectedError,
      load: async (n) => { const b = await ctx.sibling(n); if (!b) throw new Error('it is not there any more'); return readReport(b); },
      changed() { selection = null; showCard(); pz.render(); },
    });
    if (report) errors.use(report, ctx.name);
    if (!layoutName) for (const b of [bLayers, bCells]) b.hidden = true;
  }
  ctx.button({ label: 'Fit', title: 'Show everything', onClick: () => pz.fit() });
  const bRuler = ctx.button({
    label: 'Measure', icon: 'ruler', title: 'Measure a distance', pressed: false,
    onClick: () => { measuring = !measuring; ruler = null; selection = null; showCard(); bRuler.setAttribute('aria-pressed', String(measuring)); pz.render(); say(); },
  });
  const bLabels = ctx.button({ label: 'Labels', title: 'Text labels', pressed: showLabels, onClick: () => { showLabels = !showLabels; bLabels.setAttribute('aria-pressed', String(showLabels)); refresh(); pz.render(); } });
  const bNames = ctx.button({ label: 'Cell names', title: 'Outlines and names of cells', pressed: showCells, onClick: () => { showCells = !showCells; bNames.setAttribute('aria-pressed', String(showCells)); refresh(); pz.render(); } });

  function say() {
    if (measuring) { ctx.status(!ruler ? 'Tap the first point. It snaps to corners and edges.' : ruler.length === 1 ? 'Tap the second point.' : 'Tap again to start a new measurement.'); return; }
    if (!layoutName) { ctx.status(`Only the places are shown: ${report.original ? report.original.split(/[\\/]/).pop() : 'the layout'} is not next to this report.`); return; }
    const c = cells[root], w = c.size ? c.size[0] * um : c.box ? (c.box[2] - c.box[0]) * um : 0, h = c.size ? c.size[1] * um : c.box ? (c.box[3] - c.box[1]) * um : 0;
    const parts = [...(layoutName !== ctx.name ? [layoutName] : []), c.name, `${c.loose ? '≈ ' : ''}${len(w)} × ${len(h)}`];
    if (info.stats) for (const [n, one] of [[info.stats.components, 'cell'], [info.stats.nets, 'net']]) parts.push(`${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`); else parts.push(`${big(c.flat)} shapes`);
    // Often a library, or a file that was cut off: what is open is one of many.
    if (info.tops.length > 1 && info.tops.includes(root)) parts.push(`${info.tops.length - 1} more under Cells`);
    if (info.missingCount) parts.push(`${info.missingCount} cell${info.missingCount === 1 ? '' : 's'} not in this file (${info.missing.slice(0, 2).join(', ')}${info.missingCount > 2 ? ', …' : ''})`);
    ctx.status(parts.join(' · '));
  }
  // What the reader wants to say about the file, until it is dismissed.
  const noteEl = el('div', 'lay-card lay-notes');
  let notesClosed = !!saved.notesClosed || !info.notes.length;
  noteEl.hidden = notesClosed;
  { const x = el('button', 'chip-x', '\u00d7'); x.setAttribute('aria-label', 'Close notes'); x.onclick = () => { notesClosed = true; noteEl.hidden = true; }; const t = el('ul'); info.notes.slice(0, 4).forEach((n) => t.append(el('li', '', n))); noteEl.append(t, x); }
  fr.main.appendChild(noteEl);

  const ro = new ResizeObserver(layoutClass);
  ro.observe(body);
  const mo = new MutationObserver(() => { theme(); whole = null; refresh(); if (layerPanel.isOpen()) fillLayers(); showCard(); pz.render(); });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  await setRoot(root, true);
  if (saved.view) pz.restore(saved.view);
  const was = saved.errors;
  if (errors && was && (report || sib.reports.includes(was.file))) { if (!report) await errors.load(was.file); errors.restore(was); pz.render(); }
  if (errors && (saved.panel === 'errors' || (report && !ctx.state))) errors.panel.open();
  else if (saved.panel === 'cells') cellPanel.open();
  else if (saved.panel === 'layers' || (!ctx.state && fr.wide())) (info.tops.length > 1 && !ctx.state ? cellPanel : layerPanel).open();

  return {
    dispose() { ctx.signal.removeEventListener('abort', kill); clearTimeout(settle); ro.disconnect(); mo.disconnect(); pz.dispose(); kill(); body.classList.remove('chip-stack', 'chip-low'); fr.root.remove(); },
    state: () => ({ cell: cells[root].name, view: pz.state(), hidden: [...hidden], labels: showLabels, cells: showCells, panel: fr.current(), errors: errors && errors.state(), notesClosed, open: [...open].slice(0, 500) }),
    snapshot: () => pz.snapshot(),
    context() {
      const v = pz.view().visible, on = present().filter((i) => visible[i]).map((i) => layers[i].name), c = (a, b) => num((a + b) / 2 * um);
      const out = [...(layoutName && layoutName !== ctx.name ? [`layout ${layoutName}`] : []), `cell ${cells[root].name}`, on.length === present().length ? 'all layers' : `layers ${on.slice(0, 12).join(', ')}${on.length > 12 ? ` and ${on.length - 12} more` : ''}`];
      if (!pz.fitted) out.push(`view ${num((v[2] - v[0]) * um)} x ${num((v[3] - v[1]) * um)} µm around (${c(v[0], v[2])}, ${c(v[1], v[3])}) µm`);
      const s = selection && selection.list[selection.at];
      if (errors) out.push(...errors.context(selectedError()));
      if (s && s.err === undefined) out.push(`selected ${layers[s.li].name} ${s.kind} at (${num(s.xy[0] * um)}, ${num(s.xy[1] * um)}) µm in ${s.inst || s.path[s.path.length - 1] || cells[root].name}`);
      if (ruler && ruler[1]) out.push(`measured ${len(Math.hypot(ruler[1][0] - ruler[0][0], ruler[1][1] - ruler[0][1]) * um)} from (${num(ruler[0][0] * um)}, ${num(ruler[0][1] * um)}) to (${num(ruler[1][0] * um)}, ${num(ruler[1][1] * um)})`);
      return out.join('; ');
    },
  };
}
