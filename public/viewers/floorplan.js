// Where the cells of a design ended up on the FPGA, with the slowest paths
// drawn through them. floorplan-worker.js holds the design; this file draws.
//
// Colours say what a cell is, or which block of the design it belongs to.
// Everything that is picked (a colour, a cell, a path) stays bright and the
// rest steps back, so no meaning rests on telling two colours apart.
import { PanZoom } from './panzoom.js';
import { el, createPanel, createCard, uncover, facts, themeColors } from './pcb-ui.js';
import { KINDS, BLOCK_COLORS } from './floorplan-parse.js';

const LIGHT = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
const DARK = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const MAX_REPORT = 20e6, REPORTS = 6;
const num = (n) => n.toLocaleString('en-US');
const plural = (n, w) => `${num(n)} ${w}${n === 1 ? '' : 's'}`;
const ns = (v) => `${v < 0 ? '\u2212' : ''}${Math.abs(v).toFixed(Math.abs(v) < 10 ? 3 : 2)} ns`;
const narrow = () => matchMedia('(max-width: 639px)').matches;

function client(signal) {
  const worker = new Worker(new URL('./floorplan-worker.js', import.meta.url), { type: 'module' }), waiting = new Map();
  let id = 0, dead = null;
  const fail = (e) => { dead = dead || e; for (const w of waiting.values()) w.reject(e); waiting.clear(); };
  worker.onmessage = ({ data }) => { const w = waiting.get(data.id); waiting.delete(data.id); if (w) { if (data.error) w.reject(new Error(data.error)); else w.resolve(data.data); } };
  worker.onerror = (e) => fail(new Error(e.message ? `Could not read this file: ${e.message}` : 'Could not load the reader. Check the connection and try again.'));
  const stop = () => { worker.terminate(); fail(new DOMException('closed', 'AbortError')); };
  signal.addEventListener('abort', stop);
  return {
    ask: (m, transfer) => (dead ? Promise.reject(dead) : new Promise((resolve, reject) => { waiting.set(++id, { resolve, reject }); worker.postMessage({ ...m, id }, transfer || []); })),
    stop() { signal.removeEventListener('abort', stop); stop(); },
  };
}

export async function mount(body, ctx) {
  await ctx.css('pcb.css');
  const saved = ctx.state || {}, data = client(ctx.signal);
  ctx.status('Reading the floorplan');
  const copy = (await ctx.bytes()).slice(0);
  let got;
  try { got = await data.ask({ cmd: 'open', bytes: copy }, [copy]); } catch (e) { data.stop(); ctx.status(''); throw e; }
  const { info, rects, kinds, blocks, tiles } = got, N = kinds.length;
  let paths = got.paths, pathNote = '';

  const stage = el('div', { class: 'pcb-stage' });
  body.append(stage);
  const PAL = ctx.dark ? DARK : LIGHT;
  let colors = themeColors(body);
  const kindColor = KINDS.map((_, k) => (k < 6 ? PAL[k === 5 ? 6 : k] : null)); // the last kind is grey
  const color = (k) => (by === 'kind' ? kindColor[k] : k < BLOCK_COLORS ? PAL[k] : null) || colors.dim;
  const blockName = (k) => (info.blocks[k] ? info.blocks[k].name || 'Top level' : 'Other');

  // ---- state ----
  let by = saved.by === 'block' ? 'block' : 'kind';
  let only = null;        // a kind or block that stays bright
  let sel = null;         // { i, d }: a cell and what it is connected to
  let path = null;        // one of paths
  const group = () => (by === 'kind' ? kinds : blocks);
  const slotOf = (k) => (by === 'kind' ? k : Math.min(k, BLOCK_COLORS));

  // Cells by tile, and what a tile shows when it is too small for its cells.
  tiles.forEach((t) => {
    t.mix = {}; // [colour, from, to] across the tile, each as wide as its share
    for (const [n, g, last] of [['kind', kinds, 255], ['block', blocks, BLOCK_COLORS]]) {
      const c = new Map();
      for (const i of t.list) { const k = Math.min(g[i], last); c.set(k, (c.get(k) || 0) + 1); }
      let at = 0;
      t.mix[n] = [...c].sort((a, b) => a[0] - b[0]).map(([k, m]) => [k, at, at += m / t.list.length]);
    }
  });
  const centre = (i) => [(rects[i * 4] + rects[i * 4 + 2]) / 2, (rects[i * 4 + 1] + rects[i * 4 + 3]) / 2];

  // ---- drawing ----
  // Below this size single cells are specks, and a tile is drawn as one.
  const areas = Array.from(kinds, (_, i) => (rects[i * 4 + 2] - rects[i * 4]) * (rects[i * 4 + 3] - rects[i * 4 + 1])).sort((a, b) => a - b);
  const typical = Math.sqrt(areas[Math.floor(areas.length / 5)] || 1);
  const pz = new PanZoom(stage, { draw, bounds: info.box, background: colors.bg, onTap: tap, maxZoom: Math.max(20, (info.box[2] - info.box[0]) / 2) });
  pz.canvas.setAttribute('aria-label', `Floorplan of ${info.design || ctx.name}, ${plural(info.cells, 'cell')}`);

  function draw(g, v) {
    const s = v.scale, [x0, y0, x1, y1] = v.visible, b = info.box, px = 1 / s;
    const seen = (x, y, w, h) => x < x1 && x + w > x0 && y < y1 && y + h > y0;
    g.fillStyle = colors.surface;
    g.fillRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
    // The chip under the design: columns of memory, DSP and pins.
    for (const t of info.ground) {
      if (t.x > x1 || t.x + 1 < x0) continue;
      g.fillStyle = kindColor[t.kind] && by === 'kind' ? kindColor[t.kind] : colors.dim;
      g.globalAlpha = t.kind === 0 ? 0.05 : t.kind >= 5 ? 0.06 : 0.16;
      if (s * Math.abs(t.step || 1) < 6) { // one bar for the run
        const a = t.y, z = t.y + t.step * (t.n - 1);
        g.fillRect(t.x + 0.06, Math.min(a, z), 0.88, Math.abs(z - a) + t.h);
      } else for (let k = 0; k < t.n; k++) { const y = t.y + t.step * k; if (y < y1 && y + t.h > y0) g.fillRect(t.x + 0.06, y + 0.06, 0.88, t.h - 0.12); }
    }
    g.globalAlpha = 1;
    if (!info.ground.length && s > 9) {
      g.strokeStyle = colors.border; g.lineWidth = px; g.globalAlpha = 0.5; g.beginPath();
      for (let x = Math.max(b[0], Math.floor(x0)); x <= Math.min(b[2], x1); x++) { g.moveTo(x, Math.max(b[1], y0)); g.lineTo(x, Math.min(b[3], y1)); }
      for (let y = Math.max(b[1], Math.floor(y0)); y <= Math.min(b[3], y1); y++) { g.moveTo(Math.max(b[0], x0), y); g.lineTo(Math.min(b[2], x1), y); }
      g.stroke(); g.globalAlpha = 1;
    }
    g.strokeStyle = colors.dim; g.lineWidth = px;
    g.strokeRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
    g.globalAlpha = 0.55;
    for (const r of info.regions) g.strokeRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
    g.globalAlpha = 1;

    // The cells. What is picked is drawn last, over the rest.
    const all = group(), hot = path ? new Set(path.hops.map((h) => h.i)) : sel ? new Set([sel.i, ...((sel.d && sel.d.from) || []).filter((c) => !c.wide).map((c) => c.i), ...((sel.d && sel.d.to) || []).map((c) => c.i)]) : null;
    const dim = hot || only !== null, coarse = s * typical < 3.5;
    const lists = new Map();
    for (const t of tiles) {
      if (!seen(t.x, t.y, 1, t.h)) continue;
      if (coarse) { for (const [k, from, to] of t.mix[by]) { if (!lists.has(k)) lists.set(k, []); lists.get(k).push([t, from, to]); } continue; }
      for (const i of t.list) { const k = slotOf(all[i]); if (!lists.has(k)) lists.set(k, []); lists.get(k).push(i); }
    }
    for (const [k, list] of lists) {
      g.fillStyle = color(k);
      g.globalAlpha = dim ? 0.22 : 1;
      if (coarse) for (const [t, from, to] of list) { if (!dim) g.globalAlpha = 0.6 + 0.4 * Math.min(1, t.list.length / 8); const w = Math.max(1, 2 * px), h = Math.max(t.h, 2 * px); g.fillRect(t.x + (1 - w) / 2 + from * w, t.y, (to - from) * w, h); } else for (const i of list) box(g, i, 0);
    }
    if (dim) {
      g.globalAlpha = 1;
      const least = coarse ? 3 * px : 0;
      const each = (i) => { g.fillStyle = color(slotOf(all[i])); box(g, i, least); };
      if (hot) for (const i of hot) each(i); else for (const t of tiles) if (seen(t.x, t.y, 1, t.h)) for (const i of t.list) if (slotOf(all[i]) === only) each(i);
    }
    g.globalAlpha = 1;
    if (sel) {
      const [cx, cy] = centre(sel.i), d = sel.d;
      if (d) {
        lines(g, px, d.to.map((c) => [[cx, cy], centre(c.i)]), 1.2, 0.75);
        lines(g, px, d.from.filter((c) => !c.wide).map((c) => [centre(c.i), [cx, cy]]), 1.2, 0.75, [5, 4]);
      }
      const r = sel.i * 4, m = 2.5 * px;
      g.strokeStyle = colors.text; g.lineWidth = 2 * px;
      g.strokeRect(rects[r] - m, rects[r + 1] - m, rects[r + 2] - rects[r] + 2 * m, rects[r + 3] - rects[r + 1] + 2 * m);
    }
    if (path) route(g, px);
    labels(g, v);
  }
  function box(g, i, least) {
    const r = i * 4, w = rects[r + 2] - rects[r], h = rects[r + 3] - rects[r + 1];
    if (w >= least && h >= least) g.fillRect(rects[r], rects[r + 1], w, h);
    else { const W = Math.max(w, least), H = Math.max(h, least); g.fillRect(rects[r] - (W - w) / 2, rects[r + 1] - (H - h) / 2, W, H); }
  }
  function lines(g, px, list, width, alpha, dash) {
    g.strokeStyle = colors.text; g.globalAlpha = alpha; g.lineWidth = width * px;
    if (dash) g.setLineDash(dash.map((x) => x * px));
    g.beginPath();
    for (const [a, b] of list) { g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); }
    g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
  }
  // The path: a line with an edge around it that shows on any colour, a ring
  // where it starts and a filled dot where it ends.
  function route(g, px) {
    const pts = path.hops.map((h) => centre(h.i));
    g.lineJoin = g.lineCap = 'round';
    for (const [c, w] of [[colors.bg, 5], [colors.text, 2.2]]) {
      g.strokeStyle = c; g.lineWidth = w * px; g.beginPath();
      pts.forEach((p, k) => (k ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
      g.stroke();
    }
    const dot = (p, fill) => { g.beginPath(); g.arc(p[0], p[1], 5.5 * px, 0, 7); g.fillStyle = fill; g.fill(); g.strokeStyle = colors.text; g.lineWidth = 2.2 * px; g.stroke(); };
    dot(pts[0], colors.bg); dot(pts[pts.length - 1], colors.text);
  }
  const short = (name) => { const p = name.split(info.separator); return p[p.length - 1]; };
  function labels(g, v) {
    g.save();
    g.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
    g.textBaseline = 'middle';
    if (v.scale < 14) {
      g.font = `500 11px ${colors.font}`; g.textAlign = 'left'; g.fillStyle = colors.dim;
      for (const r of info.regions) { const [x, y] = v.toScreen(r.x0, r.y1); if ((r.x1 - r.x0) * v.scale > 50) g.fillText(r.name, x + 5, y + 10); }
    }
    // What a cell is, once there is room for it.
    g.textAlign = 'center'; g.font = `600 10.5px ${colors.font}`;
    const [x0, y0, x1, y1] = v.visible;
    if (v.scale > 60) for (const t of tiles) {
      if (t.x > x1 || t.x + 1 < x0 || t.y > y1 || t.y + t.h < y0) continue;
      for (const i of t.list) {
        const w = (rects[i * 4 + 2] - rects[i * 4]) * v.scale, h = (rects[i * 4 + 3] - rects[i * 4 + 1]) * v.scale;
        if (w < 34 || h < 13) continue;
        const [cx, cy] = v.toScreen(...centre(i)), text = names.get(i);
        if (text === undefined) { wanted.add(i); continue; }
        const k = slotOf(group()[i]);
        // White on the strong colours, dark on the light ones.
        g.fillStyle = color(k) === colors.dim || /f2a600|00b894|ee7fac|f47230/.test(color(k)) ? (ctx.dark ? '#12100e' : '#191919') : '#ffffff';
        if (dimmed(i)) g.fillStyle = colors.dim;
        const fit = Math.floor((w - 8) / 6);
        g.fillText(text.length > fit ? `${text.slice(0, Math.max(1, fit - 1))}\u2026` : text, cx, cy);
      }
    }
    g.restore();
    if (wanted.size) fetchNames();
  }
  const dimmed = (i) => (path ? !path.hops.some((h) => h.i === i) : sel ? sel.i !== i && !(sel.d && [...sel.d.from, ...sel.d.to].some((c) => c.i === i)) : only !== null && slotOf(group()[i]) !== only);
  // Names stay in the worker until they are on screen.
  const names = new Map(), wanted = new Set();
  let fetching = false;
  async function fetchNames() {
    if (fetching) return;
    fetching = true;
    const list = [...wanted].slice(0, 2000);
    wanted.clear();
    try { (await data.ask({ cmd: 'names', list })).forEach((n, k) => names.set(list[k], short(n))); pz.render(); } catch (_) { /* closed */ }
    fetching = false;
  }

  // ---- picking ----
  function tap([x, y]) {
    const slop = Math.max(12 / pz.scale, 0.02);
    let best = -1, bd = slop;
    for (const t of tiles) {
      if (x < t.x - slop || x > t.x + 1 + slop || y < t.y - slop || y > t.y + t.h + slop) continue;
      for (const i of t.list) {
        const r = i * 4, d = Math.hypot(Math.max(rects[r] - x, 0, x - rects[r + 2]), Math.max(rects[r + 1] - y, 0, y - rects[r + 3]));
        if (d < bd || (d === 0 && best < 0)) { bd = d; best = i; }
      }
    }
    if (best < 0) clear(); else pick(best);
  }
  function clear() { sel = null; path = null; only = null; card.hide(); fill(); pz.render(); }
  async function pick(i, go = false) {
    path = null; only = null;
    const mine = sel = { i, d: null };
    if (go) goTo(i);
    pz.render();
    try { const d = await data.ask({ cmd: 'cell', i }); if (sel !== mine || !d) return; sel.d = d; } catch (_) { return; }
    names.set(i, short(sel.d.name));
    cellCard(sel.d);
    fill();
    reveal([i]);
    pz.render();
  }
  function goTo(i) { const [x, y] = centre(i); pz.restore({ x, y, scale: Math.max(pz.scale, 22) }); }
  function reveal(list) {
    let b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const i of list) b = [Math.min(b[0], rects[i * 4]), Math.min(b[1], rects[i * 4 + 1]), Math.max(b[2], rects[i * 4 + 2]), Math.max(b[3], rects[i * 4 + 3])];
    uncover(pz, stage, card, [...pz.toScreen(b[0], b[3]), ...pz.toScreen(b[2], b[1])]);
  }
  const listed = (title, list, more = 0) => (list.length ? [el('h3', { class: 'pcb-note', style: 'padding:8px 14px 0' }, title),
    list.map((c) => el('button', { type: 'button', class: 'net-row', onClick: () => pick(c.i, true) }, el('span', null, c.name), el('em', null, c.wide ? 'goes everywhere' : ''))),
    more ? el('p', { class: 'pcb-note', style: 'padding:4px 14px' }, `and ${num(more)} more`) : null] : null);
  function cellCard(d) {
    card.show(d.name, `${d.kind} \u00b7 ${d.type}`,
      facts([['Place', d.place], ['Uses', d.what], ['Block', blockName(blocks[d.i])]]),
      el('div', { class: 'net-actions' }, el('button', { type: 'button', class: 'pcb-chip', onClick: () => { goTo(d.i); reveal([d.i]); } }, 'Zoom to it')),
      info.wired ? el('div', { class: 'net-card-list' }, listed('Comes from', d.from), listed('Goes to', d.to, d.more)) : null);
  }

  // ---- paths ----
  const title = (p) => (p.slack !== null ? `${ns(p.slack)} slack` : p.total !== null ? ns(p.total) : 'Path');
  const where = (p) => (p.start ? `${p.start} \u2192 ${p.end}` : p.from === p.to ? `${p.from}: ${p.hops[0].name} \u2192 ${p.hops[p.hops.length - 1].name}` : `${p.from} \u2192 ${p.to}`);
  const side = (p) => (p.goal !== null && p.total !== null ? `${p.total.toFixed(2)} of ${p.goal.toFixed(2)} ns` : p.total !== null && p.slack !== null ? ns(p.total) : '');
  function showPath(p, view = true) {
    sel = null; only = null; path = p;
    if (narrow()) panel.close();
    pathCard(p); fill();
    if (view) {
      let b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const h of p.hops) { const [x, y] = centre(h.i); b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)]; }
      pz.show([b[0] - 1.5, b[1] - 1.5, b[2] + 1.5, b[3] + 1.5], 0.86);
      // Above the card, or beside it: the free part of the picture.
      const c = card.root.getBoundingClientRect(), r = stage.getBoundingClientRect();
      if (c.height && r.width - c.width < 160) {
        const free = Math.max(120, c.top - r.top), k = Math.min(1, free / r.height / 0.98);
        pz.restore({ x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2, scale: Math.min(pz.scale, Math.max(pz.scale * k, Math.min((r.width * 0.86) / (b[2] - b[0] + 3), (free * 0.86) / (b[3] - b[1] + 3)))) });
        pz.panBy(0, (free - r.height) / 2);
      } else if (c.height) {
        const free = r.right - c.right - 32;
        // A long one that would run under the card: smaller, in the part beside it.
        if ((b[2] - b[0]) * pz.scale > free - 32 && pz.toScreen(b[0], b[1])[1] > c.top - r.top - 16) {
          pz.restore({ x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2, scale: Math.min(pz.scale, free / (b[2] - b[0] + 3)) });
          pz.panBy((c.right - r.left) / 2, 0);
        } else reveal(p.hops.map((h) => h.i));
      }
    }
    pz.render();
  }
  function pathCard(p) {
    const at = paths.indexOf(p);
    const step = (d) => el('button', { type: 'button', class: 'pcb-chip', disabled: !paths[at + d], onClick: () => showPath(paths[at + d]) }, d < 0 ? 'Previous' : 'Next');
    // In and out of one cell is one line.
    const rows = [];
    for (const h of p.hops) { const l = rows[rows.length - 1]; if (l && l.i === h.i) { l.delay = l.delay === null && h.delay === null ? null : (l.delay || 0) + (h.delay || 0); } else rows.push({ ...h }); }
    const logic = p.hops.reduce((s, h) => s + (h.wire ? 0 : h.delay || 0), 0), timed = p.hops.some((h) => h.delay !== null);
    card.show(title(p), `Path ${at + 1} of ${paths.length} \u00b7 ${p.from === p.to ? p.from : `${p.from} \u2192 ${p.to}`}`,
      facts([['Delay', p.total !== null ? ns(p.total) : ''], ['Allowed', p.goal !== null ? ns(p.goal) : ''], ['Speed', p.mhz ? `${p.mhz.toFixed(1)} MHz` : ''], ['In cells', timed && p.total ? `${Math.round((logic / p.total) * 100)}%, the rest in wires` : ''], ['From', p.start], ['To', p.end]]),
      el('div', { class: 'net-actions' }, step(-1), step(1)),
      el('div', { class: 'net-card-list' }, el('h3', { class: 'pcb-note', style: 'padding:8px 14px 0' }, timed ? 'Cells along it, and the delay of each step' : 'Cells along it'),
        rows.slice(0, 200).map((h) => el('button', { type: 'button', class: 'net-row', onClick: () => pick(h.i, true) }, el('span', null, h.name), el('em', null, h.delay ? ns(h.delay) : timed ? '' : h.type))),
        rows.length > 200 ? el('p', { class: 'pcb-note', style: 'padding:4px 14px' }, `and ${num(rows.length - 200)} more`) : null));
  }
  // nextpnr writes its paths to a file of its own, usually beside this one.
  async function findReport() {
    if (!info.wired) { pathNote = paths.length ? (info.corner ? `For ${info.corner}, the slowest of the conditions Quartus checks.` : '') : 'The script found no timing paths: the design has no clock constraint, or was exported without paths.'; return; }
    let list = [], stale = '';
    try { list = await ctx.siblings(); } catch (_) { /* no listing */ }
    const stem = ctx.name.replace(/\.[^.]*$/, '').toLowerCase().replace(/[-_.]?(routed|route|pnr|placed|out)$/, '');
    const score = (n) => (/report|timing|(^|[-_.])rep/.test(n) ? 2 : 0) + (stem && n.startsWith(stem) ? 1 : 0);
    const maybe = list.filter((f) => /\.json$/i.test(f.name) && f.name !== ctx.name && (f.size || 0) <= MAX_REPORT).map((f) => ({ ...f, s: score(f.name.toLowerCase()) })).sort((a, b) => b.s - a.s || (a.size || 0) - (b.size || 0)).slice(0, REPORTS);
    for (const f of maybe) {
      const bytes = await ctx.sibling(f.name);
      if (!bytes) continue;
      const r = await data.ask({ cmd: 'report', bytes }, [bytes]);
      if (r && !r.stale) { paths = r.paths; pathNote = `From ${f.name}.`; return; }
      if (r) stale = stale || f.name;
    }
    pathNote = stale ? `${stale} is the report of another run: its cells are in other places. Write both files in one run.` : 'No timing report next to this file. Run nextpnr with --report timing.json to see the slowest paths here.';
  }

  // ---- panel ----
  const btn = {};
  let tabName = ['cells', 'paths', 'find'].includes(saved.tab) ? saved.tab : 'cells';
  ctx.button({ label: 'Fit', title: 'Show the whole chip', onClick: () => pz.fit() });
  // Where nearly all of the logic is: the pins are around the edge of the chip,
  // and a few cells next to them must not decide what is shown.
  const inner = [...kinds.keys()].filter((i) => kinds[i] !== 4 && kinds[i] !== 5).map(centre);
  const most = (a) => { const v = inner.map((c) => c[a]).sort((x, y) => x - y); return [v[Math.floor(v.length * 0.05)], v[Math.ceil(v.length * 0.95) - 1]]; };
  const [mx, my] = [most(0), most(1)], core = [mx[0] - 2, my[0] - 2, mx[1] + 2, my[1] + 2];
  if (inner.length && (core[2] - core[0]) * (core[3] - core[1]) < 0.4 * (info.box[2] - info.box[0]) * (info.box[3] - info.box[1])) ctx.button({ label: 'Zoom to design', title: 'Show the part of the chip with the logic', onClick: () => pz.show(core, 0.9) });
  btn.paths = ctx.button({ label: 'Slowest paths', icon: 'wave', title: 'Slowest paths', pressed: false, onClick: () => tab('paths') });
  btn.cells = ctx.button({ label: 'Colours', icon: 'layers', title: 'What the colours mean', pressed: false, onClick: () => tab('cells') });
  btn.find = ctx.button({ label: 'Find', title: 'Find a cell', pressed: false, onClick: () => tab('find') });
  const TITLES = { cells: 'Colours', paths: 'Slowest paths', find: 'Find' };
  const panel = createPanel(body, 'Floorplan', () => lit());
  const card = createCard(body, clear);
  const lit = () => { for (const k of Object.keys(btn)) btn[k].setAttribute('aria-pressed', String(panel.isOpen && tabName === k)); };
  function tab(name) {
    if (panel.isOpen && tabName === name) { panel.close(); return; }
    tabName = name; fill(true); panel.open(); lit();
    if (name === 'find') query.focus({ preventScroll: true });
  }
  const query = el('input', { type: 'search', placeholder: 'Name or type of a cell', enterkeyhint: 'search', 'aria-label': 'Find a cell', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  const results = el('div');
  let typing = 0, asked = 0;
  query.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(search, 120); });
  query.addEventListener('keydown', (e) => { if (e.key !== 'Escape') e.stopPropagation(); });
  async function search() {
    const q = query.value, my = ++asked;
    let r;
    try { r = await data.ask({ cmd: 'find', query: q }); } catch (_) { return; }
    if (my !== asked) return;
    results.replaceChildren(...(r.list.length ? r.list.map((c) => el('button', { type: 'button', class: 'net-row', onClick: () => { query.blur(); if (narrow()) panel.close(); pick(c.i, true); } }, el('span', null, c.name), el('em', null, c.type))) : [el('p', { class: 'pcb-note', style: 'padding:4px 16px' }, q.trim() ? 'No cell has that in its name.' : `Searches all ${num(N)} cells.`)]),
      ...(r.count > r.list.length ? [el('p', { class: 'pcb-note', style: 'padding:6px 16px' }, `${r.count > 5000 ? 'More than 5,000' : num(r.count)} match. Type more of the name.`)] : []));
  }
  function fill(force) {
    panel.root.querySelector('strong').textContent = TITLES[tabName];
    const c = panel.content, top = c.scrollTop;
    if (tabName === 'find') { if (!force && query.isConnected) return; c.replaceChildren(el('div', { class: 'net-find' }, query), results); search(); return; }
    if (tabName === 'paths') {
      c.replaceChildren(el('div', { style: 'padding:6px 0' }, paths.map((p) => el('button', { type: 'button', class: 'net-row', 'aria-current': String(p === path), onClick: () => showPath(p) },
        el('span', null, el('strong', null, title(p)), el('br'), el('small', { class: 'pcb-note' }, where(p))), el('em', null, side(p))))),
      ...(pathNote ? [el('p', { class: 'pcb-note', style: 'padding:6px 16px' }, pathNote)] : []));
      c.scrollTop = top;
      return;
    }
    const chip = (k, label) => el('button', { type: 'button', class: 'pcb-chip', 'aria-pressed': String(by === k), onClick: () => { by = k; only = null; fill(); pz.render(); } }, label);
    const counts = new Map(), g = group();
    for (let i = 0; i < N; i++) { const k = slotOf(g[i]); counts.set(k, (counts.get(k) || 0) + 1); }
    const row = (k, name) => el('button', { type: 'button', class: 'pcb-layer', 'aria-pressed': String(only === null || only === k), style: `--c:${color(k)}`, onClick: () => { only = only === k ? null : k; sel = null; path = null; card.hide(); fill(); pz.render(); } },
      el('i'), el('span', { class: 'pcb-layer-name' }, name), el('em', null, num(counts.get(k))));
    const keys = [...counts.keys()].sort((a, b) => a - b);
    c.replaceChildren(el('div', { class: 'pcb-chips' }, chip('kind', 'By kind'), chip('block', 'By block')),
      el('div', { style: 'padding:6px 0' }, keys.map((k) => row(k, by === 'kind' ? KINDS[k] : k < BLOCK_COLORS ? blockName(k) : `${plural(info.blockCount - BLOCK_COLORS, 'smaller block')}`))),
      el('div', { class: 'pcb-sec' }, el('p', { class: 'pcb-note' }, 'Tap one to see only that.'),
        info.whole ? null : el('p', { class: 'pcb-note' }, 'The outline is around the part in use: this file does not say how large the chip is.'),
        [...info.notes, ...info.remarks].map((n) => el('p', { class: 'pcb-note' }, n))));
    c.scrollTop = top;
  }
  function say() {
    ctx.status([info.design, info.part, plural(info.cells, 'cell'), info.unplaced ? `${num(info.unplaced)} without a place` : '', info.notes.length ? 'not complete' : ''].filter(Boolean).join(' \u00b7 '));
  }
  const mo = new MutationObserver(() => { colors = themeColors(body); pz.background = colors.bg; pz.render(); });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  say(); fill();
  await findReport().catch((e) => { if (e.name === 'AbortError') throw e; });
  if (saved.view) pz.restore(saved.view);
  if (Number.isInteger(saved.only) && saved.only >= 0) only = saved.only;
  if (saved.panel || (!ctx.state && !narrow())) panel.open();
  if (saved.path && paths[saved.path - 1]) showPath(paths[saved.path - 1], !saved.view); else if (saved.cell) { const r = await data.ask({ cmd: 'find', query: saved.cell }); if (r.list[0] && r.list[0].name === saved.cell) pick(r.list[0].i); }
  fill(true); lit(); pz.render();

  return {
    dispose() { clearTimeout(typing); mo.disconnect(); data.stop(); pz.dispose(); body.classList.remove('pcb-has-panel'); },
    state: () => ({ view: pz.state(), by, only, tab: tabName, panel: panel.isOpen, path: path ? paths.indexOf(path) + 1 : 0, cell: sel && sel.d ? sel.d.name : '' }),
    snapshot: () => pz.snapshot(),
    context() {
      const out = [`floorplan of ${info.design || 'a design'}${info.part ? ` on ${info.part}` : ''}, ${plural(info.cells, 'cell')}, coloured by ${by}`];
      if (only !== null) out.push(`only ${by === 'kind' ? KINDS[only] : blockName(only)} bright`);
      if (sel && sel.d) out.push(`selected ${sel.d.name} (${sel.d.type}) at ${sel.d.place}`);
      if (path) out.push(`showing path ${paths.indexOf(path) + 1}: ${title(path)}, ${where(path)}, ${path.hops.length} steps`);
      else if (paths.length) out.push(`slowest path ${title(paths[0])}, ${where(paths[0])}`);
      return out.join('; ');
    },
  };
}
