// A synthesised netlist (Yosys JSON) drawn as a schematic.
//
// netlist-worker.js parses it and answers questions, elkjs (vendored, in a
// worker of its own) places the cells and routes the wires, this file draws
// them on a canvas. A module with too many cells to read as one drawing opens
// as an overview, and is explored a piece at a time from a port, a cell or a
// search result.
import { PanZoom } from './panzoom.js';
import { applyLayout, DRAW_LIMIT, looksLikeNetlist } from './netlist-parse.js';
import { el, createPanel, createCard, uncover, facts, themeColors } from './pcb-ui.js';

// Lets the text viewer recognise a .json that is one of these.
export { looksLikeNetlist };

const LAYOUT_MS = 25000;
const ANYWAY_LIMIT = 900; // "Draw all of it" is offered up to here
const plural = (n, w) => `${n.toLocaleString('en-US')} ${w}${n === 1 ? '' : 's'}`;

// Ask a worker things; every question gets its own promise.
function client(worker, signal) {
  const waiting = new Map();
  let id = 0, dead = null;
  const fail = (e) => { dead = dead || e; for (const w of waiting.values()) w.reject(e); waiting.clear(); };
  worker.onmessage = ({ data }) => {
    const w = waiting.get(data.id);
    if (!w) return;
    waiting.delete(data.id);
    if (data.error) w.reject(new Error(typeof data.error === 'string' ? data.error : data.error.message || 'The layout failed.')); else w.resolve(data.data);
  };
  worker.onerror = (e) => fail(new Error(e.message ? `Could not read this file: ${e.message}` : 'Could not load the reader. Check the connection and try again.'));
  const stop = () => { worker.terminate(); fail(new DOMException('closed', 'AbortError')); };
  signal.addEventListener('abort', stop);
  return {
    ask(message, transfer) {
      if (dead) return Promise.reject(dead);
      return new Promise((resolve, reject) => { const n = ++id; waiting.set(n, { resolve, reject }); worker.postMessage({ ...message, id: n }, transfer || []); });
    },
    stop() { signal.removeEventListener('abort', stop); stop(); },
    get dead() { return !!dead; },
  };
}

// A netlist nextpnr wrote after place and route is two pictures: where the
// cells are, which opens first, and the schematic.
const isRouted = (bytes) => {
  if (!/Next Generation Place and Route/.test(new TextDecoder().decode(new Uint8Array(bytes, 0, Math.min(4096, bytes.byteLength))))) return false;
  return new TextDecoder().decode(bytes).includes('"NEXTPNR_BEL"');
};
export async function mount(body, ctx) {
  if (!isRouted(await ctx.bytes())) return schematic(body, ctx);
  const { mount: floorplan } = await import('./floorplan.js');
  const saved = ctx.state || {}, states = { floor: saved.floor || null, wires: saved.wires || null };
  let which = saved.which === 'wires' ? 'wires' : 'floor', cur = null, off = null, gone = false;
  async function show(name) {
    if (cur) { states[which] = cur.state(); cur.dispose(); cur = null; }
    if (off) off();
    which = name;
    body.replaceChildren();
    const own = new AbortController(), stop = () => own.abort(), buttons = [];
    ctx.signal.addEventListener('abort', stop);
    off = () => { ctx.signal.removeEventListener('abort', stop); own.abort(); for (const b of buttons) b.remove(); };
    const mine = own.signal, live = () => !mine.aborted;
    const sub = {
      ...ctx, signal: mine, state: states[name],
      button: (o) => { const b = live() ? ctx.button(o) : document.createElement('button'); buttons.push(b); return b; },
      status: (t) => { if (live()) ctx.status(t); }, toast: (t) => { if (live()) ctx.toast(t); },
    };
    const h = await (name === 'floor' ? floorplan : schematic)(body, sub);
    if (gone || !live()) { h.dispose(); return; }
    cur = h;
    const other = name === 'floor' ? 'wires' : 'floor';
    sub.button({ label: name === 'floor' ? 'Schematic' : 'Floorplan', icon: name === 'floor' ? 'circuit' : 'layers', title: name === 'floor' ? 'The netlist as a schematic' : 'Where the cells are on the chip', onClick: () => show(other).catch((e) => { if (e.name !== 'AbortError') { ctx.toast(e.message); if (other === 'wires') show('floor').catch(() => {}); } }) });
  }
  await show(which);
  return {
    dispose() { gone = true; if (cur) cur.dispose(); if (off) off(); },
    state: () => ({ ...states, [which]: cur ? cur.state() : states[which], which }),
    get snapshot() { return cur && cur.snapshot; },
    context: () => (cur ? cur.context() : ''),
  };
}

async function schematic(body, ctx) {
  await ctx.css('pcb.css');
  const saved = ctx.state || {};
  const data = client(new Worker(new URL('./netlist-worker.js', import.meta.url), { type: 'module' }), ctx.signal);
  ctx.status('Reading the netlist');
  const copy = (await ctx.bytes()).slice(0);
  let info;
  try { info = await data.ask({ cmd: 'open', bytes: copy }, [copy]); } catch (e) { data.stop(); ctx.status(''); throw e; }
  if (!info.modules.length) { data.stop(); throw new Error('This netlist has only empty modules.'); }

  const colors = themeColors(body);
  const stage = el('div', { class: 'pcb-stage' });
  body.append(stage);
  const INK = ctx.dark
    ? { reg: '#7cb7ff', regFill: '#17273a', sub: '#ffb074', subFill: '#33241a', port: '#6fd6a8', portFill: '#16302a', cell: '#c9c0b4', cellFill: '#24201d', wire: '#8d847a', bus: '#b9afa2', tag: '#9f95ff', fixed: '#a79d90' }
    : { reg: '#1f5fbf', regFill: '#e6effc', sub: '#b0560c', subFill: '#fdeedd', port: '#0c6b43', portFill: '#e0f4ea', cell: '#4a5361', cellFill: '#ffffff', wire: '#8b93a0', bus: '#5a6472', tag: '#5b45c9', fixed: '#6b7480' };

  let elk = null, pz = null, over = null;
  let module = null, graph = null, only = null, history = [];
  let sel = null; // { node?, net? }
  let job = 0;

  // ---- Layout ----------------------------------------------------------
  let laying = 0;
  async function layout(g, elkGraph) {
    // elk can't be interrupted: a drawing nobody waits for any more would hold
    // up the next one, so its worker goes with it.
    if (laying && elk) elk.stop();
    if (!elk || elk.dead) {
      elk = client(new Worker(new URL('../vendor/elkjs/elk-worker.min.js', import.meta.url)), ctx.signal);
      elk.ask({ cmd: 'register', algorithms: ['layered'] }).catch(() => {});
    }
    let timer = 0;
    laying++;
    const mine = elk;
    const late = new Promise((_, no) => { timer = setTimeout(() => { mine.stop(); no(new Error('This is too tangled to lay out here. Start from a port or a cell instead.')); }, LAYOUT_MS); });
    try { return applyLayout(g, await Promise.race([mine.ask({ cmd: 'layout', graph: elkGraph, layoutOptions: {}, options: { logging: false, measureExecutionTime: false } }), late])); } finally { clearTimeout(timer); laying--; }
  }
  const current = () => info.modules.find((m) => m.name === module);

  function say(extra) {
    const m = current();
    ctx.status([m.label, plural(m.cells, 'cell'), m.registers ? plural(m.registers, 'register bit') : '', only && graph ? `showing ${graph.cells}` : '', extra].filter(Boolean).join(' · '));
  }

  // Draw a module: all of it, or the part around some nodes.
  async function open(name, { seeds = null, keep = null, add = null, all = false, select = null, net = null, view = null } = {}) {
    const m = info.modules.find((x) => x.name === name) || info.modules[0];
    const my = ++job;
    const before = module;
    if (!seeds && !keep && !all && m.cells > DRAW_LIMIT) {
      module = m.name; graph = null; only = null; sel = null;
      card.hide();
      overview(m);
      fillPanel(); controls(); say();
      return;
    }
    module = m.name;
    say('laying it out');
    try {
      const r = await data.ask({ cmd: 'graph', module: m.name, seeds, only: keep, add });
      if (my !== job) return;
      const g = await layout(r.graph, r.elk);
      if (my !== job) return;
      graph = g; only = r.only;
      index();
      if (over) { over.remove(); over = null; }
      show(view, select, before === m.name && !!add, net);
    } catch (e) {
      if (e.name === 'AbortError' || my !== job) return;
      if (!graph && !over) overview(m, e.message); else ctx.toast(e.message);
      if (before) module = graph || over ? (over ? m.name : before) : m.name;
    }
    fillPanel(); controls(); say();
  }

  // ---- Lookups for the drawing on screen -------------------------------
  let nodes = new Map(), byNet = new Map(), pinAt = new Map();
  function index() {
    nodes = new Map(graph.nodes.map((n) => [n.id, n]));
    byNet = new Map();
    for (const e of graph.edges) { if (!byNet.has(e.net)) byNet.set(e.net, []); byNet.get(e.net).push(e); }
    pinAt = new Map();
    for (const n of graph.nodes) for (const p of n.pins) pinAt.set(p, n);
  }
  // The world box, padded so that a tiny module isn't blown up to fill a screen.
  function bounds() {
    const r = stage.getBoundingClientRect(), max = 1.5;
    const w = Math.max(graph.w + 24, r.width / max), h = Math.max(graph.h + 24, r.height / max);
    const cx = graph.w / 2, cy = graph.h / 2;
    return [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
  }
  function show(view, select, stay, net) {
    const old = stay && sel && pz ? pz.scale : 0;
    if (!pz) pz = new PanZoom(stage, { draw, bounds: bounds(), flipY: false, background: colors.bg, onTap: tap, maxZoom: 400 }); else pz.setBounds(bounds());
    pz.canvas.hidden = false;
    pz.canvas.setAttribute('aria-label', `Schematic of ${current().label}, ${plural(graph.cells, 'cell')}`);
    pz.fit();
    sel = null; card.hide();
    if (view) pz.restore(view);
    if (net && !select && pinAt.size && [...pinAt.keys()].some((p) => p.net === net)) pickNet(net);
    if (select && nodes.has(select)) {
      if (net) pickNet(net); else pickNode(select);
      const n = nodes.get(select);
      // Start close enough to read what was asked for.
      if (!view && Math.max(pz.scale, old) < 0.75) pz.restore({ x: n.x + n.w / 2, y: n.y + n.h / 2, scale: 0.75 });
      else if (!view && old) pz.restore({ x: n.x + n.w / 2, y: n.y + n.h / 2, scale: old });
    }
    pz.render();
  }

  // ---- Drawing ---------------------------------------------------------
  function draw(g, v) {
    if (!graph) return;
    const k = v.scale, [x0, y0, x1, y1] = v.visible;
    const hot = sel ? sel.hot : null; // nets that stay bright
    const fade = 0.22;
    // Readable or not drawn: below this size text is only grey noise.
    const least = v.dpr >= 2 ? 4 : 5.4;
    const small = k * 10.5 >= least, tiny = k * 12 >= least;
    g.lineJoin = 'round'; g.lineCap = 'round';
    for (const pass of hot ? [0, 1] : [0]) {
      for (const e of graph.edges) {
        const on = hot && hot.has(e.net);
        if (hot && !!on !== (pass === 1)) continue;
        g.globalAlpha = hot && !on ? fade : 1;
        g.strokeStyle = g.fillStyle = on ? colors.accent : e.width > 1 ? INK.bus : INK.wire;
        g.lineWidth = Math.max((e.width > 1 ? 2.4 : 1.2) * (on ? 1.3 : 1), (on ? 1.8 : 0.7) / k);
        g.beginPath();
        for (const l of e.lines || []) { g.moveTo(l[0], l[1]); for (let i = 2; i < l.length; i += 2) g.lineTo(l[i], l[i + 1]); }
        g.stroke();
        if (small) for (let i = 0; i < (e.dots || []).length; i += 2) { g.beginPath(); g.arc(e.dots[i], e.dots[i + 1], e.width > 1 ? 3.4 : 2.6, 0, 7); g.fill(); }
      }
    }
    for (const n of graph.nodes) {
      if (n.x > x1 || n.y > y1 || n.x + n.w < x0 || n.y + n.h < y0) continue;
      const on = sel && sel.near.has(n.id), me = sel && sel.node === n.id;
      g.globalAlpha = sel && !on ? 0.32 : 1;
      cell(g, n, k, { small, tiny, me, hot });
    }
    g.globalAlpha = 1;
  }

  function cell(g, n, k, { small, tiny, me, hot }) {
    const { x: sx, w, h } = n.sym, x = n.x + sx, y = n.y;
    const ink = n.kind !== 'cell' ? INK.port : n.sub ? INK.sub : n.ff ? INK.reg : INK.cell;
    const fill = n.kind !== 'cell' ? INK.portFill : n.sub ? INK.subFill : n.ff ? INK.regFill : INK.cellFill;
    // Stubs from the wire's end to the symbol, and the labels that replace wires.
    for (const p of n.pins) {
      const py = n.y + p.y, px = n.x + p.x;
      const lit = hot && ((p.net && hot.has(p.net)) || (p.from && p.from.some((id) => hot.has(id))));
      g.strokeStyle = lit ? colors.accent : p.width > 1 ? INK.bus : INK.wire;
      g.lineWidth = Math.max((p.width > 1 ? 2.4 : 1.2) * (lit ? 1.3 : 1), (lit ? 1.8 : 0.7) / k);
      if (p.note) { label(g, p, px, py, n, small, lit); continue; }
      const edge = p.side === 'W' ? x + inset(n, p.y) : x + w;
      if (p.side !== 'S' && Math.abs(edge - px) > 0.5) { g.beginPath(); g.moveTo(px, py); g.lineTo(edge, py); g.stroke(); }
      if (p.side === 'S') { g.beginPath(); g.moveTo(px, py); g.lineTo(px, y + h - 6); g.stroke(); }
      if (small && p.slice && p.side === 'W') { g.fillStyle = lit ? colors.accent : colors.dim; g.font = `9.5px ${colors.font}`; g.textAlign = 'right'; g.textBaseline = 'bottom'; g.fillText(p.slice, edge - 4, py - 1.5); }
    }
    g.beginPath();
    outline(g, n, x, y, w, h);
    g.fillStyle = fill; g.fill();
    g.strokeStyle = me ? colors.accent : ink;
    g.lineWidth = Math.max(me ? 3 : 1.4, (me ? 2 : 0.8) / k);
    g.stroke();
    if (/^(not|nand|nor|xnor)$/.test(n.shape)) { g.beginPath(); g.arc(x + w - 3.5, y + h / 2, 3.5, 0, 7); g.fillStyle = fill; g.fill(); g.stroke(); }
    if (n.shape === 'xor' || n.shape === 'xnor') { g.beginPath(); g.moveTo(x, y + 2); g.quadraticCurveTo(x + 9, y + h / 2, x, y + h - 2); g.stroke(); }
    g.textBaseline = 'middle';
    if (!tiny) {
      // Zoomed out: only the type, as large as the box allows.
      const size = Math.min(h * 0.5, ((w - 6) / Math.max(3, n.label.length)) * 1.65);
      if (n.shape === 'box' && size * k >= 5) { g.fillStyle = ink; g.font = `600 ${size}px ${colors.font}`; g.textAlign = 'center'; g.fillText(n.label, x + w / 2, y + h / 2); }
      return;
    }
    if (n.kind !== 'cell') { g.fillStyle = colors.text; g.font = `600 12px ${colors.font}`; g.textAlign = 'center'; g.fillText(n.label, x + w / 2, y + h / 2 + 0.5); return; }
    if (n.shape === 'op') { g.fillStyle = colors.text; g.font = `600 17px ${colors.font}`; g.textAlign = 'center'; g.fillText(n.text, x + w / 2, y + h / 2 + 1); return; }
    if (n.shape === 'mux') { if (small) { g.fillStyle = colors.dim; g.font = `9px ${colors.font}`; g.textAlign = 'left'; for (const p of n.pins) if (p.side === 'W') g.fillText(p.name === 'A' ? '0' : p.name === 'B' ? '1' : p.name, x + 4, y + p.y); } return; }
    if (n.shape !== 'box') return;
    g.textAlign = 'center';
    g.fillStyle = ink; g.font = `600 12px ${colors.font}`;
    g.fillText(n.label, x + w / 2, y + 12);
    if (n.name) { g.fillStyle = colors.dim; g.font = `10px ${colors.font}`; g.fillText(n.name, x + w / 2, y + 26); }
    if (!small) return;
    g.font = `10.5px ${colors.font}`;
    for (const p of n.pins) {
      const left = p.side === 'W', clock = n.ff && left && /^(CLK|CK|C|CLOCK)$/i.test(p.name);
      if (clock) { g.beginPath(); g.moveTo(x, y + p.y - 5); g.lineTo(x + 8, y + p.y); g.lineTo(x, y + p.y + 5); g.strokeStyle = ink; g.lineWidth = 1.2; g.stroke(); }
      g.fillStyle = colors.text; g.textAlign = left ? 'left' : 'right';
      g.fillText(p.name, left ? x + (clock ? 12 : 7) : x + w - 7, y + p.y);
    }
  }
  // How far the left edge of a curved or slanted symbol is from its box.
  const inset = (n, py) => (/^(or|nor|xor|xnor)$/.test(n.shape) ? 9 * (1 - ((py / n.sym.h) * 2 - 1) ** 2) * 0.5 : 0);
  function outline(g, n, x, y, w, h) {
    const mid = y + h / 2, bubble = /^(not|nand|nor|xnor)$/.test(n.shape) ? 7 : 0, r = x + w - bubble;
    switch (n.shape) {
      case 'and': case 'nand': { const c = Math.min(h / 2, w * 0.55); g.moveTo(x, y); g.lineTo(r - c, y); g.ellipse(r - c, mid, c, h / 2, 0, -Math.PI / 2, Math.PI / 2); g.lineTo(x, y + h); g.closePath(); break; }
      case 'or': case 'nor': case 'xor': case 'xnor': { const o = /^x/.test(n.shape) ? 5 : 0; g.moveTo(x + o, y); g.quadraticCurveTo(x + w * 0.62, y, r, mid); g.quadraticCurveTo(x + w * 0.62, y + h, x + o, y + h); g.quadraticCurveTo(x + o + 9, mid, x + o, y); g.closePath(); break; }
      case 'not': case 'buf': g.moveTo(x, y + 2); g.lineTo(r, mid); g.lineTo(x, y + h - 2); g.closePath(); break;
      case 'mux': g.moveTo(x, y); g.lineTo(x + w, y + 11); g.lineTo(x + w, y + h - 11); g.lineTo(x, y + h); g.closePath(); break;
      case 'op': g.arc(x + w / 2, mid, w / 2, 0, Math.PI * 2); break;
      case 'port': {
        const a = 10; // an arrow in the direction of the signal
        if (n.kind === 'io') { g.moveTo(x + a, y); g.lineTo(x + w - a, y); g.lineTo(x + w, mid); g.lineTo(x + w - a, y + h); g.lineTo(x + a, y + h); g.lineTo(x, mid); } else { g.moveTo(x, y); g.lineTo(x + w - a, y); g.lineTo(x + w, mid); g.lineTo(x + w - a, y + h); g.lineTo(x, y + h); }
        g.closePath(); break;
      }
      default: g.roundRect(x, y, w, h, n.sub ? 7 : 4);
    }
  }
  // A net's name at a pin, where a wire would only add clutter.
  function label(g, p, px, py, n, small, lit) {
    const { x: sx, w, h } = n.sym, x = n.x + sx;
    const edge = p.side === 'W' ? x + inset(n, p.y) : p.side === 'S' ? 0 : x + w;
    g.beginPath();
    if (p.side === 'S') { g.moveTo(px, n.y + h - 6); g.lineTo(px, n.y + h + 6); } else { g.moveTo(edge, py); g.lineTo(edge + (p.side === 'W' ? -8 : 8), py); }
    g.stroke();
    if (!small) return;
    g.font = `${p.fixed ? '' : '500 '}10.5px ${p.fixed ? colors.mono : colors.font}`;
    g.fillStyle = lit ? colors.accent : p.fixed || p.note === 'open' ? INK.fixed : INK.tag;
    g.textBaseline = 'middle';
    if (p.side === 'S') { g.textAlign = 'center'; g.fillText(p.note, px, n.y + h + 13); return; }
    g.textAlign = p.side === 'W' ? 'right' : 'left';
    g.fillText(p.note, edge + (p.side === 'W' ? -11 : 11), py + 0.5);
  }

  // ---- Picking ---------------------------------------------------------
  function tap([x, y]) {
    const slop = 9 / pz.scale;
    let best = null, bd = Infinity;
    for (const n of graph.nodes) {
      const s = n.sym, nx = n.x + s.x;
      if (x >= nx - slop / 2 && x <= nx + s.w + slop / 2 && y >= n.y - slop / 2 && y <= n.y + s.h + slop / 2) { best = { node: n.id }; bd = 0; break; }
      for (const p of n.pins) {
        if (!p.note || !p.net) continue;
        const inRow = p.side === 'S' ? Math.abs(x - (n.x + p.x)) < 40 && y > n.y + s.h : (p.side === 'W' ? x < nx && x > n.x - 4 : x > nx + s.w && x < n.x + n.w + 4) && Math.abs(y - (n.y + p.y)) < 10 + slop / 2;
        if (inRow) { best = { net: p.net }; bd = 0; break; }
      }
      if (best) break;
    }
    if (!best) for (const e of graph.edges) for (const l of e.lines || []) for (let i = 2; i < l.length; i += 2) {
      const ax = l[i - 2], ay = l[i - 1], bx = l[i] - ax, by = l[i + 1] - ay, L = bx * bx + by * by;
      const t = L ? Math.max(0, Math.min(1, ((x - ax) * bx + (y - ay) * by) / L)) : 0;
      const d = Math.hypot(ax + t * bx - x, ay + t * by - y);
      if (d < slop && d < bd) { bd = d; best = { net: e.net }; }
    }
    if (!best) clear(); else if (best.node) pickNode(best.node); else pickNet(best.net);
  }
  function clear() { sel = null; card.hide(); pz.render(); }

  function pickNode(id) {
    const hot = new Set(), near = new Set([id]);
    for (const p of nodes.get(id).pins) if (p.net) hot.add(p.net);
    for (const e of graph.edges) {
      if (e.from === id) near.add(e.to);
      if (e.to === id) { near.add(e.from); hot.add(e.net); }
    }
    for (const n of graph.nodes) for (const p of n.pins) if (p.net && hot.has(p.net) && p.side === 'E') near.add(n.id);
    sel = { node: id, hot, near, name: nodes.get(id).label };
    pz.render();
    describe(data.ask({ cmd: 'node', module, node: id }), nodeCard);
  }
  function pickNet(net) {
    const near = new Set();
    for (const e of byNet.get(net) || []) { near.add(e.from); near.add(e.to); }
    for (const [p, n] of pinAt) if (p.net === net) near.add(n.id);
    sel = { net, hot: new Set([net]), near, name: '' };
    pz.render();
    describe(data.ask({ cmd: 'net', module, net }), netCard);
  }
  async function describe(promise, fill) {
    const mine = sel;
    try { const d = await promise; if (d && sel === mine) { sel.name = d.name || sel.name; fill(d); clearCard(); } } catch (e) { if (e.name !== 'AbortError') ctx.toast(e.message); }
  }
  function clearCard() {
    const n = sel && sel.node && nodes.get(sel.node);
    if (n) uncover(pz, stage, card, [...pz.toScreen(n.x, n.y), ...pz.toScreen(n.x + n.w, n.y + n.h)]);
  }
  // Go to a node wherever it is: on this drawing, or by drawing around it.
  function visit(id, net = null) {
    if (graph && nodes.has(id)) {
      const n = nodes.get(id);
      pz.restore({ x: n.x + n.w / 2, y: n.y + n.h / 2, scale: Math.max(pz.scale, 0.8) });
      if (net) pickNet(net); else pickNode(id);
    } else go({ seeds: [id], select: id, net });
  }
  const srcLine = (src) => (src.length ? el('span', { class: 'net-src' }, src.slice(0, 4).join('\n').replace(/\n/g, ', ')) : '');
  const around = (id) => [
    only ? el('button', { type: 'button', class: 'pcb-chip', onClick: () => go({ keep: only, add: [id], select: id }) }, 'Show more around it') : null,
    graph.cells > 12 ? el('button', { type: 'button', class: 'pcb-chip', onClick: () => go({ seeds: [id], select: id }) }, 'Only what is around it') : null,
  ].filter(Boolean);
  function nodeCard(d) {
    const what = d.kind === 'cell' ? (d.module ? 'module instance' : 'cell') : `${{ in: 'input', out: 'output', io: 'in/out' }[d.kind]} port${d.width > 1 ? `, ${d.width} bits` : ''}`;
    const acts = [d.module ? el('button', { type: 'button', class: 'pcb-chip', onClick: () => enter(d.module) }, 'Open this module') : null, ...around(d.id)].filter(Boolean);
    card.show(d.kind === 'cell' ? d.label : d.name, d.kind === 'cell' ? `${what} ${d.name}` : what,
      facts([['Source', srcLine(d.src)]]),
      acts.length ? el('div', { class: 'net-actions' }, acts) : null,
      el('div', { class: 'net-card-list' }, d.pins.map((p) => el(p.id ? 'button' : 'div', { class: 'net-row', type: p.id ? 'button' : null, onClick: p.id ? () => pickNet(p.id) : null },
        el('span', null, `${p.name}${p.width > 1 ? ` [${p.width}]` : ''} ${p.dir === 'output' ? '→' : p.dir === 'input' ? '←' : '↔'}`), el('em', null, p.net)))),
      d.params.length ? el('h3', { class: 'pcb-note', style: 'padding:8px 0 4px' }, 'Parameters') : null, facts(d.params));
  }
  function netCard(d) {
    const row = (x) => el('button', { type: 'button', class: 'net-row', onClick: () => visit(x.id) }, el('span', null, x.text));
    card.show(d.name, `net${d.width > 1 ? `, ${d.width} bits` : ''}, ${plural(d.count, 'load')}`,
      facts([['Source', srcLine(d.src)]]),
      el('div', { class: 'net-card-list' }, el('h3', { class: 'pcb-note', style: 'padding:6px 14px 0' }, 'Driven by'), row(d.driver),
        d.loads.length ? el('h3', { class: 'pcb-note', style: 'padding:6px 14px 0' }, 'Goes to') : null, d.loads.map(row),
        d.count > d.loads.length ? el('p', { class: 'pcb-note', style: 'padding:6px 14px' }, `and ${plural(d.count - d.loads.length, 'more')}`) : null));
  }

  // ---- Moving between modules and views --------------------------------
  function spot() { return { module, only, view: pz && graph ? pz.state() : null, all: !!graph && !only }; }
  function go(opts) { history.push(spot()); if (history.length > 40) history.shift(); return open(module, opts); }
  function enter(name) { history.push(spot()); return open(name); }
  function back() { const h = history.pop(); if (h) open(h.module, { keep: h.only, all: h.all, view: h.view }); }

  function overview(m, problem) {
    if (over) over.remove();
    if (pz) pz.canvas.hidden = true;
    const most = m.types.length ? m.types[0][1] : 1;
    const dirs = { input: 'in', output: 'out', inout: 'in/out' };
    over = el('div', { class: 'pcb-files', tabindex: '0', style: 'z-index:1' }, el('div', { class: 'net-over' },
      el('header', null, el('strong', null, m.label), el('span', null, [plural(m.cells, 'cell'), m.registers && plural(m.registers, 'register bit'), plural(m.nets, 'named net'), plural(m.ports.length, 'port')].filter(Boolean).join(' · '))),
      el('div', { class: 'pcb-sec' }, el('p', { class: 'pcb-note' }, problem || 'Too many cells to read as one drawing. Start from a port or a block below, or use Find to start from a signal.')),
      m.cells <= ANYWAY_LIMIT && !problem ? el('div', { class: 'pcb-chips' }, el('button', { type: 'button', class: 'pcb-chip', onClick: () => go({ all: true }) }, 'Draw all of it anyway')) : null,
      m.subs.length ? el('div', { class: 'pcb-sec' }, el('h3', null, 'Modules inside')) : null,
      m.subs.map((s) => el('button', { type: 'button', class: 'net-row', onClick: () => enter(s.name) }, el('span', null, s.label), el('em', null, s.count > 1 ? `${s.count} times` : ''))),
      m.types.length ? el('div', { class: 'pcb-sec' }, el('h3', null, 'Cells by type')) : null,
      m.types.slice(0, 40).map(([t, n]) => el('div', { class: 'net-type' }, el('span', null, t.replace(/^\$_?|_$/g, '')), el('b', { style: `width:${Math.max(1, (n / most) * 100)}%` }), el('em', null, n.toLocaleString('en-US')))),
      m.types.length > 40 ? el('p', { class: 'pcb-note', style: 'padding:4px 16px' }, `and ${plural(m.types.length - 40, 'more type')}`) : null,
      m.ports.length ? el('div', { class: 'pcb-sec' }, el('h3', null, 'Ports')) : null,
      m.ports.slice(0, 400).map((p) => el('button', { type: 'button', class: 'net-row', onClick: () => go({ seeds: [`p:${p.name}`], select: `p:${p.name}` }) }, el('span', null, p.name), el('em', null, `${dirs[p.dir] || p.dir}${p.width > 1 ? `, ${p.width} bits` : ''}`)))));
    stage.append(over);
  }

  // ---- Controls --------------------------------------------------------
  const btn = {};
  btn.back = ctx.button({ label: 'Back', title: 'Back to the previous view', onClick: back });
  btn.mods = ctx.button({ label: info.modules.length > 1 ? `Modules (${info.modules.length})` : 'Module', title: 'Modules in this netlist', icon: 'layers', pressed: false, onClick: () => tab('mods') });
  btn.find = ctx.button({ label: 'Find', title: 'Find a cell, net or port', pressed: false, onClick: () => tab('find') });
  btn.over = ctx.button({ label: 'Overview', title: 'The whole module', onClick: () => { history.push(spot()); open(module); } });
  btn.fit = ctx.button({ label: 'Fit', title: 'Fit the drawing to the screen', onClick: () => { if (graph && !over) { pz.setBounds(bounds()); } } });
  let panelTab = saved.tab || 'mods';
  const panel = createPanel(body, 'Netlist', () => controls());
  const card = createCard(body, clear);
  const query = el('input', { type: 'search', placeholder: 'Cell, net or port', enterkeyhint: 'search', 'aria-label': 'Find a cell, net or port', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  const results = el('div');
  let typing = 0;
  query.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(find, 120); });

  function tab(name) {
    if (panel.isOpen && panelTab === name) { panel.close(); return; }
    panelTab = name;
    fillPanel();
    panel.open();
    controls();
    if (name === 'find') query.focus({ preventScroll: true });
  }
  function controls() {
    const set = (b, on) => b.setAttribute('aria-pressed', String(on));
    set(btn.mods, panel.isOpen && panelTab === 'mods');
    set(btn.find, panel.isOpen && panelTab === 'find');
    btn.back.style.display = history.length ? '' : 'none';
    btn.over.style.display = module && (only || (graph && current().cells > DRAW_LIMIT)) ? '' : 'none';
    btn.fit.disabled = !graph || !!over;
  }
  function fillPanel() {
    panel.root.querySelector('strong').textContent = panelTab === 'find' ? 'Find' : 'Modules';
    if (panelTab === 'find') {
      if (query.parentNode && query.isConnected) return;
      panel.content.replaceChildren(el('div', { class: 'net-find' }, query), results);
      find();
      return;
    }
    panel.content.replaceChildren(el('div', { style: 'padding:6px 0' }, info.modules.slice(0, 1000).map((m) => el('button', { type: 'button', class: 'net-row', 'aria-current': String(m.name === module), onClick: () => { if (m.name !== module || only) enter(m.name); if (matchMedia('(max-width: 639px)').matches) panel.close(); } },
      el('span', null, m.label), el('em', null, `${plural(m.cells, 'cell')}${m.top ? ' · top' : m.used > 1 ? ` · used ${m.used}×` : ''}`)))),
    el('div', { class: 'pcb-sec' }, el('p', { class: 'pcb-note' }, [info.creator && `Written by ${info.creator}.`, info.boxes ? `${plural(info.boxes, 'library cell')} left out of this list.` : ''].filter(Boolean).join(' '))));
  }
  let asked = 0;
  async function find() {
    const q = query.value, my = ++asked;
    if (!q.trim()) { results.replaceChildren(el('p', { class: 'pcb-note', style: 'padding:4px 16px' }, `Searches ${current() ? current().label : 'this module'}.`)); return; }
    let list;
    try { list = await data.ask({ cmd: 'find', module, query: q }); } catch (_) { return; }
    if (my !== asked) return;
    results.replaceChildren(...(list.length ? list.map((r) => el('button', { type: 'button', class: 'net-row', onClick: () => {
      query.blur();
      if (matchMedia('(max-width: 639px)').matches) panel.close();
      visit(r.id, r.net);
    } }, el('span', null, r.text), el('em', null, r.kind))) : [el('p', { class: 'pcb-note', style: 'padding:4px 16px' }, 'Nothing by that name.')]));
  }

  const start = info.modules.find((m) => m.name === saved.module) || info.modules[0];
  await open(start.name, saved.module === start.name ? { keep: saved.only, all: saved.all, view: saved.view, select: saved.node, net: saved.net } : {});
  if (saved.panel) panel.open();
  controls();

  return {
    dispose() { job++; clearTimeout(typing); data.stop(); if (elk) elk.stop(); if (pz) pz.dispose(); body.classList.remove('pcb-has-panel'); },
    state: () => ({ ...spot(), node: sel && sel.node, net: sel && sel.net, tab: panelTab, panel: panel.isOpen }),
    // The overview is text; there is nothing to draw on.
    get snapshot() { return graph && !over ? () => pz.snapshot() : undefined; },
    context: () => {
      const m = current();
      return [`netlist module ${m.label} (${plural(m.cells, 'cell')})`, over ? 'overview' : only ? `showing ${graph.cells} cells of it` : '',
        sel ? `selected: ${sel.net ? 'net ' : ''}${sel.name}` : ''].filter(Boolean).join('; ');
    },
  };
}
