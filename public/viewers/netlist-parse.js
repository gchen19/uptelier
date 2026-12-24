// Yosys JSON netlist (write_json) -> modules, statistics, and a graph ready for
// layout. Pure: runs in netlist-worker.js and in the tests.
//
// In the file every wire bit is a number and a port or pin is a list of them
// (or "0" "1" "x" "z"). The graph joins pins, not bits: one edge per pair of
// (output pin, input pin), labelled with the slice when it is not the whole bus.
// Constants and nets that go everywhere (clock, reset) become a label at the
// pin instead of a wire; drawn as wires they bury everything else.

export const MAX_FILE = 64e6;
export const DRAW_LIMIT = 260;  // more cells than this gets the overview first
const EXPLORE = 36;             // cells drawn around a starting point
const TAG_FANOUT = 10;          // a net with more loads becomes a label

// Is this JSON text a Yosys netlist? Cheap: looks at the start, not the whole.
export function looksLikeNetlist(text) {
  const head = String(text).slice(0, 4096);
  if (/^\s*\{\s*"creator"\s*:\s*"Yosys/.test(head)) return true;
  return /^\s*\{\s*("creator"\s*:\s*"[^"]*"\s*,\s*)?"modules"\s*:\s*\{/.test(head) && /"(port_directions|netnames|cells)"\s*:\s*\{/.test(String(text).slice(0, 200000));
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const entries = (v) => (isObj(v) ? Object.entries(v) : []);

export function parseDesign(text) {
  if (text.length > MAX_FILE) throw new Error('This netlist is too large to open here. Write one module at a time, or use Source.');
  if (!text.trim()) throw new Error('This file is empty.');
  let j;
  try { j = JSON.parse(text); } catch (_) { throw new Error('This file is not complete JSON.'); }
  if (!isObj(j) || !isObj(j.modules)) throw new Error('This is not a Yosys netlist (there are no modules in it).');
  const design = { creator: typeof j.creator === 'string' ? j.creator.split('(')[0].trim() : '', modules: new Map() };
  for (const [name, m] of entries(j.modules)) if (isObj(m)) design.modules.set(name, tidy(m));
  if (!design.modules.size) throw new Error('This netlist has no modules.');
  return design;
}

// Keep only entries of the shape the rest of this file counts on.
function tidy(m) {
  const only = (o, ok) => { const out = Object.create(null); for (const [k, v] of entries(o)) if (isObj(v) && ok(v)) out[k] = v; return out; };
  const pins = (c) => { const out = {}; for (const [k, v] of entries(c.connections)) if (Array.isArray(v)) out[k] = v; c.connections = out; return true; };
  return {
    attributes: isObj(m.attributes) ? m.attributes : {},
    ports: only(m.ports, (p) => Array.isArray(p.bits)),
    cells: only(m.cells, pins),
    netnames: only(m.netnames, (n) => Array.isArray(n.bits)),
  };
}

const flag = (m, name) => { const v = m.attributes && m.attributes[name]; return v !== undefined && /[1-9]/.test(String(v)); };
export const isBox = (m) => flag(m, 'blackbox') || flag(m, 'whitebox') || !entries(m.cells).length && !entries(m.netnames).length;

// Parameter values are strings of bits, or text. "…1000" -> 8.
export function paramText(v) {
  const s = String(v);
  if (/^[01]+$/.test(s) && s.length > 1) {
    if (s.length <= 32) return String(parseInt(s, 2));
    if (!/1/.test(s)) return '0';
    return `${s.length}'h${BigInt(`0b${s}`).toString(16)}`;
  }
  return s.replace(/ $/, '').slice(0, 300); // yosys pads text that looks like bits
}

// $paramod\counter\WIDTH=s32'…1000 -> counter (WIDTH=8)
export function moduleLabel(name, m) {
  const own = name.startsWith('$paramod') ? name.split('\\')[1] || name : name.replace(/^\\/, '');
  const base = String((m && m.attributes && typeof m.attributes.hdlname === 'string' && m.attributes.hdlname.replace(/^\\/, '')) || own);
  const params = [...name.matchAll(/\\([^\\=]+)=(?:s?\d+'([01]+)|([^\\]*))/g)].map((p) => `${p[1]}=${p[2] ? parseInt(p[2], 2) : p[3]}`);
  return params.length ? `${base} (${params.join(', ').slice(0, 80)})` : base;
}

export function summary(design) {
  const used = new Map();
  for (const [name, m] of design.modules) {
    if (isBox(m)) continue;
    for (const [, c] of entries(m.cells)) if (isObj(c) && design.modules.has(c.type) && c.type !== name) used.set(c.type, (used.get(c.type) || 0) + 1);
  }
  const list = [];
  for (const [name, m] of design.modules) {
    if (isBox(m)) continue;
    const types = new Map(), subs = new Map();
    let cells = 0, bits = 0;
    for (const [, c] of entries(m.cells)) {
      if (!isObj(c) || c.type === '$scopeinfo') continue;
      cells++;
      const def = design.modules.get(c.type);
      if (def && !isBox(def)) subs.set(c.type, (subs.get(c.type) || 0) + 1); else types.set(String(c.type), (types.get(String(c.type)) || 0) + 1);
    }
    for (const [, c] of entries(m.cells)) if (isObj(c) && kindOf(String(c.type)).ff) bits += Object.entries(c.connections || {}).filter(([p]) => p === 'Q').reduce((n, [, b]) => n + b.length, 0);
    list.push({
      name, label: moduleLabel(name, m), top: flag(m, 'top'), used: used.get(name) || 0, cells,
      registers: bits, nets: entries(m.netnames).filter(([, n]) => isObj(n) && !n.hide_name).length,
      ports: entries(m.ports).map(([p, d]) => ({ name: p, dir: d.direction, width: (d.bits || []).length })),
      types: [...types].sort((a, b) => b[1] - a[1]), subs: [...subs].map(([n, k]) => ({ name: n, label: moduleLabel(n, design.modules.get(n)), count: k })),
      src: srcOf(m),
    });
  }
  // The top first, then what nothing else uses, then by size.
  list.sort((a, b) => b.top - a.top || !!a.used - !!b.used || b.cells - a.cells);
  return { creator: design.creator, modules: list, boxes: design.modules.size - list.length };
}

const srcOf = (o) => (o && o.attributes && typeof o.attributes.src === 'string' ? o.attributes.src.slice(0, 4000).split('|').filter(Boolean) : []);

// ---- What a cell looks like ---------------------------------------------

const OPS = { add: '+', sub: '−', mul: '×', div: '÷', mod: '%', pow: '^', eq: '=', eqx: '=', ne: '≠', nex: '≠', lt: '<', le: '≤', gt: '>', ge: '≥', shl: '≪', sshl: '≪', shr: '≫', sshr: '⋙', shift: '≫', shiftx: '≫', neg: '−', pos: '+' };
const GATES = {
  and: 'and', logic_and: 'and', reduce_and: 'and', or: 'or', logic_or: 'or', reduce_or: 'or', reduce_bool: 'or', xor: 'xor', reduce_xor: 'xor',
  xnor: 'xnor', reduce_xnor: 'xnor', not: 'not', logic_not: 'not', nand: 'nand', nor: 'nor', andnot: 'and', ornot: 'or', buf: 'buf',
};
export function kindOf(type) {
  const fine = /^\$_([A-Z]+?)(\d*)_/.exec(type);
  const word = type.startsWith('$') ? type.replace(/^\$_?/, '').replace(/_$/, '').toLowerCase() : '';
  if (/^\$(s?dff|adff|aldff|dffe|dffsr|sdffc?e|adffe|aldffe|dffsre|ff|dlatch|adlatch|sr)/.test(type) || /^\$_(S?DFF|ALDFF|DLATCH|SR|FF)/.test(type)
    || /^(SB_DFF|FD[RSCPE]+E?$|TRELLIS_FF|LUTFF|DFF|dff|SLE$|LDCE|LDPE)/.test(type) || /(^|_)(dff|sdf|dfxtp|dfrtp|dfstp|dlxtp|DFF)/.test(type)) return { shape: 'box', ff: true };
  if (/^\$(_N?MUX|p?mux|bmux|demux)/.test(type)) return { shape: 'mux' };
  if (GATES[word]) return { shape: GATES[word], tag: /^(logic|reduce)/.test(word) ? word.split('_')[0] : '' };
  if (fine && GATES[fine[1].toLowerCase()]) return { shape: GATES[fine[1].toLowerCase()] };
  if (OPS[word]) return { shape: 'op', text: OPS[word] };
  return { shape: 'box', mem: /mem|RAM|BRAM/.test(type) };
}
const cellLabel = (type) => type.replace(/^\\/, '').replace(/^\$_?|_$/g, '') || type;

// ---- Nets ---------------------------------------------------------------

// A pin may be called "constructor": look at own keys only, and only at words.
const stated = (o, pin) => (isObj(o) && Object.hasOwn(o, pin) && /^(input|output|inout)$/.test(o[pin]) ? o[pin] : '');
const isConst = (b) => typeof b !== 'number';

// Index one module: who drives each bit, who reads it, what it is called.
export function indexModule(design, name) {
  const m = design.modules.get(name);
  if (!m) throw new Error('That module is not in the file.');
  const cells = new Map(), driver = new Map(), names = new Map(), loads = new Map();
  const guess = (type, pin) => {
    const def = design.modules.get(type);
    const d = def && def.ports && def.ports[pin] && def.ports[pin].direction;
    return d || (/^(Y|Q|QN|O|O\d|OUT|ZN?|X|CO|DO.*|RD_DATA|RDATA)$/.test(pin) ? 'output' : 'input');
  };
  const nodes = []; // { id, kind, type, pins: [{ name, dir, bits }] }
  for (const [p, d] of entries(m.ports)) {
    if (!isObj(d)) continue;
    const bits = Array.isArray(d.bits) ? d.bits : [];
    const kind = d.direction === 'input' ? 'in' : d.direction === 'output' ? 'out' : 'io';
    nodes.push({ id: `p:${p}`, name: p, kind, type: '', pins: [{ name: p, dir: kind === 'in' ? 'output' : kind === 'out' ? 'input' : 'inout', bits }] });
  }
  for (const [c, d] of entries(m.cells)) {
    if (!isObj(d) || d.type === '$scopeinfo') continue;
    const pins = entries(d.connections).filter(([, b]) => Array.isArray(b)).map(([pin, bits]) => ({ name: pin, dir: stated(d.port_directions, pin) || guess(d.type, pin), bits }));
    nodes.push({ id: `c:${c}`, name: c, kind: 'cell', type: String(d.type), hidden: !!d.hide_name, pins });
    cells.set(c, d);
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  // Real outputs drive first; a two-way pin only when nothing else does.
  for (const pass of ['output', 'inout']) for (const n of nodes) for (const p of n.pins) if (p.dir === pass) p.bits.forEach((b, i) => { if (!isConst(b) && !driver.has(b)) driver.set(b, { n, p, i }); });
  for (const n of nodes) for (const p of n.pins) {
    if (p.dir === 'output') continue;
    const seen = new Set();
    for (const b of p.bits) {
      if (isConst(b) || seen.has(b)) continue;
      const d = driver.get(b);
      if (d && d.p === p) continue; // a two-way pin that ended up driving
      seen.add(b);
      if (!loads.has(b)) loads.set(b, []);
      loads.get(b).push({ n, p });
    }
  }
  // Names: the author's own win over generated ones, short ones over long.
  const rank = (a) => (a.hide ? 1000 : 0) + a.name.length;
  for (const [w, d] of entries(m.netnames)) {
    if (!isObj(d) || !Array.isArray(d.bits)) continue;
    const info = { name: w, hide: !!d.hide_name, width: d.bits.length, offset: d.offset || 0, up: !!d.upto, src: srcOf(d) };
    d.bits.forEach((b, i) => { if (!isConst(b)) { const old = names.get(b); if (!old || rank(info) < rank(old.info)) names.set(b, { info, i }); } });
  }
  return { design, name, m, nodes, byId, cells, driver, loads, names };
}

// The name of a list of bits: "count", "count[3:0]", "8'hc7", "{a, b[1]}".
export function bitsText(ix, bits) {
  if (!bits.length) return 'nothing';
  if (bits.every(isConst)) {
    const s = bits.slice().reverse().join('');
    if (/^[01]+$/.test(s)) return s.length === 1 ? s : `${s.length}'h${BigInt(`0b${s}`).toString(16)}`;
    return `${s.length}'b${/^(.)\1+$/.test(s) ? s[0] : s.slice(0, 40)}`;
  }
  const parts = [];
  for (let i = 0; i < bits.length;) {
    const at = ix.names.get(bits[i]);
    let j = i + 1;
    if (isConst(bits[i])) { while (j < bits.length && isConst(bits[j])) j++; parts.push(bitsText(ix, bits.slice(i, j))); i = j; continue; }
    if (!at) { while (j < bits.length && !isConst(bits[j]) && !ix.names.has(bits[j])) j++; parts.push(j - i > 1 ? `${j - i} unnamed bits` : 'unnamed'); i = j; continue; }
    while (j < bits.length) { const q = ix.names.get(bits[j]); if (!q || q.info !== at.info || q.i !== at.i + (j - i)) break; j++; }
    const { info } = at, hi = at.i + (j - i) - 1 + info.offset, lo = at.i + info.offset, n = pretty(info.name);
    parts.push(info.width === j - i ? n : hi === lo ? `${n}[${lo}]` : `${n}[${hi}:${lo}]`);
    i = j;
  }
  return parts.length === 1 ? parts[0] : `{${parts.reverse().slice(0, 6).join(', ')}${parts.length > 6 ? ', …' : ''}}`;
}

// Names yosys made up carry the source line and a number: keep what tells a
// reader something. "$counter.v:6$eq$10_Y" -> "eq#10", "$0\\q[7:0]" -> "q (next)".
export function pretty(name) {
  const s = String(name).replace(/^\\/, '');
  if (s[0] !== '$') return s;
  const next = /^\$\d+\\(.+?)(\[\d+:\d+\])?$/.exec(s);
  if (next) return `${next[1]} (next)`;
  const m = /^\$[^$]*:\d+\$([a-z_]+)\$(\d+)(?:_[A-Z]+)?$/.exec(s) || /^\$([a-z_]+)(?:\$[^$]*)?\$(\d+)(?:_[A-Z]+)?$/.exec(s);
  if (m) return `${m[1] === 'auto' ? '' : m[1]}#${m[2]}`;
  return s.length > 34 ? `…${s.slice(-32)}` : s;
}

const slice = (idx) => { // [4,5,6,7] -> 7:4
  if (idx.length === 1) return `[${idx[0]}]`;
  const run = idx.every((v, i) => !i || v === idx[i - 1] + 1);
  return run ? `[${idx[idx.length - 1]}:${idx[0]}]` : `[${idx.length} bits]`;
};

// Where the bits of a reading pin come from: [{ d: driver, from: [], to: [] }].
function sources(ix, pin) {
  const by = new Map();
  let consts = 0, open = 0;
  pin.bits.forEach((b, i) => {
    if (isConst(b)) { consts++; return; }
    const d = ix.driver.get(b);
    if (!d || d.p === pin) { open++; return; }
    if (!by.has(d.p)) by.set(d.p, { n: d.n, p: d.p, from: [], to: [] });
    const g = by.get(d.p); g.from.push(d.i); g.to.push(i);
  });
  return { list: [...by.values()], consts, open };
}
const pinLoads = (ix, p) => { const s = new Set(); for (const b of p.bits) for (const l of ix.loads.get(b) || []) s.add(l.p); return s; };

// ---- The graph ----------------------------------------------------------

const CLOCK = /^(CLK|CK|C|CLOCK|GCLK|WCLK|RCLK|WR_CLK|RD_CLK)$/i, RESET = /^(ARST|SRST|RST|RSTN|R|S|ARSTN|LSR|SR|CLR|PRE|NRST|RESET_B|SET_B)$/i;
const chars = (s) => { let n = 0; for (const c of s) n += c === c.toUpperCase() && /[A-Z]/.test(c) ? 1.15 : /[ilj.,:'[\]|]/.test(c) ? 0.62 : 1; return n; };
const textW = (s, size) => Math.ceil(chars(s) * size * 0.58);
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// Cells around some starting nodes, without spreading through nets that touch
// everything. grow: ids whose neighbours are always taken.
export function neighbourhood(ix, seeds, limit = EXPLORE) {
  const keep = new Set(seeds.filter((s) => ix.byId.has(s)));
  let edge = [...keep];
  while (edge.length && keep.size < limit) {
    const next = [];
    for (const id of edge) for (const o of neighbours(ix, id)) {
      if (keep.size >= limit) break;
      if (!keep.has(o)) { keep.add(o); next.push(o); }
    }
    edge = next;
  }
  return keep;
}
// More of the drawing around a node: its neighbours, and where they are all
// there already the ones behind them, until there is something new to see.
export function grow(ix, set, id, most = Math.min(400, set.size + 40)) {
  const out = new Set(set), seen = new Set([id]);
  out.add(id);
  const before = out.size;
  let edge = [id];
  while (edge.length && out.size - before < 8 && out.size < most) {
    const next = [];
    for (const n of edge) for (const o of neighbours(ix, n)) {
      if (seen.has(o) || out.size >= most) continue;
      seen.add(o); out.add(o); next.push(o);
    }
    edge = next;
  }
  return out;
}
export function neighbours(ix, id) {
  const out = new Set(), n = ix.byId.get(id);
  if (!n) return out;
  for (const p of n.pins) {
    if (p.dir !== 'output') for (const s of sources(ix, p).list) if (pinLoads(ix, s.p).size <= TAG_FANOUT) out.add(s.n.id);
    if (p.dir !== 'input') { const l = pinLoads(ix, p); if (l.size <= TAG_FANOUT) for (const b of p.bits) for (const q of ix.loads.get(b) || []) out.add(q.n.id); }
  }
  out.delete(id);
  return out;
}

// only: a Set of node ids to draw, or null for the whole module.
export function buildGraph(ix, only = null) {
  const chosen = ix.nodes.filter((n) => !only || only.has(n.id));
  const inside = new Set(chosen.map((n) => n.id));
  const busy = chosen.length > 14;
  const outNodes = [], edges = [], tagged = new Map();
  const netId = (n, p) => `${n.id}|${p.name}`;
  // Which outputs are drawn as labels instead of wires.
  const asTag = (n, p) => {
    const k = netId(n, p);
    if (!tagged.has(k)) {
      const l = [];
      for (const b of p.bits) for (const q of ix.loads.get(b) || []) l.push(q);
      const pins = new Set(l.map((q) => q.p));
      const clocky = busy && l.length > 0 && l.every((q) => q.n.kind === 'cell' && kindOf(q.n.type).ff && (CLOCK.test(q.p.name) || RESET.test(q.p.name))) && pins.size > 3;
      tagged.set(k, pins.size > TAG_FANOUT || clocky);
    }
    return tagged.get(k);
  };
  for (const n of chosen) {
    const def = n.kind === 'cell' ? ix.design.modules.get(n.type) : null;
    const sub = !!def && !isBox(def);
    const k = n.kind === 'cell' ? (sub ? { shape: 'box' } : kindOf(n.type)) : { shape: 'port' };
    const node = {
      id: n.id, kind: n.kind, shape: k.shape, ff: !!k.ff, sub, text: k.text || '', pins: [],
      label: n.kind === 'cell' ? short(sub ? moduleLabel(n.type, def) : cellLabel(n.type), 30) : short(pretty(n.name), 40),
      name: n.kind === 'cell' && !n.hidden ? short(pretty(n.name), 26) : '',
    };
    for (const p of n.pins) {
      const pin = { name: p.name, side: p.dir === 'output' || (p.dir === 'inout' && p.bits.some((b) => { const d = ix.driver.get(b); return d && d.p === p; })) ? 'E' : 'W', width: p.bits.length, note: '', net: '' };
      if (pin.side === 'E') {
        pin.net = netId(n, p);
        if (asTag(n, p)) { pin.note = short(bitsText(ix, p.bits), 22); pin.tag = true; }
        else if (only) {
          // Loads outside the part that is drawn: say that there is more.
          const outside = new Set();
          for (const b of p.bits) for (const q of ix.loads.get(b) || []) if (!inside.has(q.n.id)) outside.add(q.p);
          if (outside.size && !p.bits.some((b) => (ix.loads.get(b) || []).some((q) => inside.has(q.n.id)))) { pin.note = short(bitsText(ix, p.bits), 22); pin.more = true; }
        }
      } else {
        const s = sources(ix, p);
        const notes = [], slices = [];
        for (const g of s.list) {
          const whole = g.from.length === g.p.bits.length && s.list.length === 1 && !s.consts && !s.open;
          const id = netId(g.n, g.p);
          if (!inside.has(g.n.id) || asTag(g.n, g.p)) {
            notes.push(bitsText(ix, g.to.map((i) => p.bits[i])));
            pin.net = pin.net || id;
            pin.tag = true;
            if (!inside.has(g.n.id)) pin.more = true;
            continue;
          }
          pin.from = [...(pin.from || []), id];
          edges.push({ from: g.n.id, fromPin: g.p.name, to: n.id, toPin: p.name, width: g.from.length, net: id });
          // Part of a bus: which bits leave it, or which bits of the pin they reach.
          if (!whole) slices.push(g.from.length === g.p.bits.length ? `to ${slice(g.to)}` : slice(g.from));
        }
        if (p.bits.length && s.consts === p.bits.length) { pin.note = bitsText(ix, p.bits); pin.fixed = true; }
        else if (notes.length) pin.note = short(notes.length > 1 ? `{${notes.join(', ')}}` : notes[0], 22);
        else if (slices.length) pin.slice = slices.length > 2 ? `${slices.length} joined` : short(slices.join(' '), 18);
        else if (s.open === p.bits.length && p.bits.length && n.kind === 'cell') pin.note = 'open';
      }
      node.pins.push(pin);
    }
    size(node);
    outNodes.push(node);
  }
  return { nodes: outNodes, edges, cells: chosen.filter((n) => n.kind === 'cell').length };
}

// Sizes in px at 100 %. A node's box includes the room for the labels at its
// pins, so the layout keeps wires clear of them: sym is the drawn symbol.
const ROW = 18;
function size(node) {
  const L = node.pins.filter((p) => p.side === 'W'), R = node.pins.filter((p) => p.side === 'E');
  const noteW = (list) => Math.max(0, ...list.map((p) => (p.note ? textW(p.note, 10.5) + 16 : p.slice ? textW(p.slice, 9.5) + 12 : 0)));
  const padL = noteW(L), padR = noteW(R);
  let w, h, top = 0;
  if (node.kind !== 'cell') { w = textW(node.label, 12) + 26; h = 26; } else if (node.shape === 'box') {
    const tw = Math.max(textW(node.label, 12), textW(node.name, 10)) + 24;
    const pw = Math.max(0, ...L.map((p) => textW(p.name, 10.5))) + Math.max(0, ...R.map((p) => textW(p.name, 10.5))) + 40;
    top = node.name ? 34 : 22;
    w = Math.max(64, tw, pw);
    h = top + Math.max(1, L.length, R.length) * ROW + 4;
  } else if (node.shape === 'mux') { w = 26; h = Math.max(54, (L.length - 1) * ROW + 22); } else if (node.shape === 'op') { w = 38; h = 38; } else { w = node.shape === 'not' || node.shape === 'buf' ? 32 : 44; h = Math.max(34, L.length * 14 + 6); }
  // A mux's select comes in from below.
  const sel = node.shape === 'mux' ? L.find((p) => p.name === 'S') : null;
  const left = L.filter((p) => p !== sel);
  // Labels under a mux need no room on its left.
  const pl = sel && sel.note ? Math.max(noteW(left), 0) : padL;
  node.sym = { x: pl, y: 0, w, h, top };
  node.w = pl + w + padR;
  node.h = h;
  const spread = (list, x) => list.forEach((p, i) => {
    p.x = x;
    p.y = node.shape === 'box' ? top + i * ROW + ROW / 2 : (h * (i + 1)) / (list.length + 1);
  });
  spread(left, 0);
  spread(R, node.w);
  if (sel) {
    sel.side = 'S';
    if (sel.note) { node.h = h + 20; const extra = Math.max(0, (textW(sel.note, 10.5) + 8 - w) / 2 - pl); if (extra) { node.sym.x += extra; node.w += extra; for (const p of R) p.x += extra; } }
    sel.x = node.sym.x + w / 2; sel.y = node.h;
  }
}

// For elkjs: fixed pins, left to right.
export function toElk(graph) {
  const pinId = (n, p) => `${n}\n${p}`;
  return {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.edgeRouting': 'ORTHOGONAL',
      'elk.spacing.nodeNode': '22', 'elk.spacing.edgeNode': '12', 'elk.spacing.edgeEdge': '9',
      'elk.layered.spacing.nodeNodeBetweenLayers': '34', 'elk.layered.spacing.edgeNodeBetweenLayers': '14', 'elk.layered.spacing.edgeEdgeBetweenLayers': '9',
      'elk.layered.nodePlacement.strategy': graph.nodes.length > 150 ? 'BRANDES_KOEPF' : 'NETWORK_SIMPLEX',
      'elk.layered.thoroughness': graph.nodes.length > 150 ? '4' : '10', 'elk.aspectRatio': '1.4', 'elk.spacing.componentComponent': '30',
      'elk.layered.feedbackEdges': 'true',
      // Unwired ports stay in the column with the others instead of a row of their own.
      'elk.separateConnectedComponents': 'false',
    },
    children: graph.nodes.map((n) => ({
      id: n.id, width: n.w, height: n.h,
      layoutOptions: { 'elk.portConstraints': 'FIXED_POS', ...(n.kind === 'in' ? { 'elk.layered.layering.layerConstraint': 'FIRST' } : n.kind === 'out' ? { 'elk.layered.layering.layerConstraint': 'LAST' } : {}) },
      ports: n.pins.map((p) => ({ id: pinId(n.id, p.name), x: p.x, y: p.y, width: 0, height: 0, layoutOptions: { 'elk.port.side': { W: 'WEST', E: 'EAST', S: 'SOUTH' }[p.side] } })),
    })),
    edges: graph.edges.map((e, i) => ({ id: `e${i}`, sources: [pinId(e.from, e.fromPin)], targets: [pinId(e.to, e.toPin)] })),
  };
}

// Put elk's coordinates into the graph.
export function applyLayout(graph, laid) {
  const at = new Map((laid.children || []).map((c) => [c.id, c]));
  for (const n of graph.nodes) { const c = at.get(n.id) || { x: 0, y: 0 }; n.x = c.x; n.y = c.y; }
  (laid.edges || []).forEach((e) => {
    const g = graph.edges[+e.id.slice(1)];
    if (!g) return;
    g.lines = (e.sections || []).map((s) => [s.startPoint, ...(s.bendPoints || []), s.endPoint].flatMap((p) => [p.x, p.y]));
    g.dots = (e.junctionPoints || []).flatMap((p) => [p.x, p.y]);
  });
  // elk also marks where wires of different nets run together into one pin. A
  // dot there would read as a short, so only a net's own forks keep theirs.
  const byNet = new Map();
  for (const e of graph.edges) { if (!byNet.has(e.net)) byNet.set(e.net, []); byNet.get(e.net).push(...(e.lines || [])); }
  for (const e of graph.edges) {
    const dots = e.dots || [], keep = [];
    for (let i = 0; i < dots.length; i += 2) if (forks(byNet.get(e.net), dots[i], dots[i + 1])) keep.push(dots[i], dots[i + 1]);
    e.dots = keep;
  }
  graph.w = laid.width || 100;
  graph.h = laid.height || 100;
  return graph;
}

// Do these right-angled lines leave (x, y) in three directions or more?
function forks(lines, x, y) {
  let ways = 0;
  const E = 0.01;
  for (const l of lines) for (let i = 2; i < l.length; i += 2) {
    const ax = Math.min(l[i - 2], l[i]), bx = Math.max(l[i - 2], l[i]), ay = Math.min(l[i - 1], l[i + 1]), by = Math.max(l[i - 1], l[i + 1]);
    if (x < ax - E || x > bx + E || y < ay - E || y > by + E) continue;
    if (ax < x - E) ways |= 1;
    if (bx > x + E) ways |= 2;
    if (ay < y - E) ways |= 4;
    if (by > y + E) ways |= 8;
  }
  return ways === 7 || ways === 11 || ways > 12;
}

// ---- Details ------------------------------------------------------------

const endName = (ix, n, p) => (n.kind === 'cell' ? `${ix.design.modules.has(n.type) ? moduleLabel(n.type, ix.design.modules.get(n.type)) : cellLabel(n.type)} ${pretty(n.name)} · ${p.name}` : `port ${pretty(n.name)}`);

export function describeNode(ix, id) {
  const n = ix.byId.get(id);
  if (!n) return null;
  const raw = n.kind === 'cell' ? ix.cells.get(n.name) : ix.m.ports[n.name];
  const net = n.kind === 'cell' ? null : ix.m.netnames && ix.m.netnames[n.name];
  const def = ix.design.modules.get(n.type);
  return {
    id, kind: n.kind, name: n.name.replace(/^\\/, ''), type: n.type, module: def && !isBox(def) ? n.type : '',
    label: def && !isBox(def) ? moduleLabel(n.type, def) : n.type, width: n.kind === 'cell' ? 0 : n.pins[0].bits.length,
    src: srcOf(n.kind === 'cell' ? raw : net),
    params: entries(raw.parameters).map(([k, v]) => [k, paramText(v)]).slice(0, 60),
    pins: n.pins.slice(0, 200).map((p) => {
      const s = p.dir === 'output' ? null : sources(ix, p);
      const d = s && s.list[0];
      return { name: p.name, dir: p.dir, width: p.bits.length, net: bitsText(ix, p.bits), id: p.dir === 'output' ? `${n.id}|${p.name}` : d ? `${d.n.id}|${d.p.name}` : '' };
    }),
  };
}

export function describeNet(ix, netId) {
  const cut = netId.lastIndexOf('|');
  const n = ix.byId.get(netId.slice(0, cut));
  const p = n && n.pins.find((q) => q.name === netId.slice(cut + 1));
  if (!p) return null;
  const loads = new Map();
  for (const b of p.bits) for (const l of ix.loads.get(b) || []) loads.set(l.p, l);
  const first = p.bits.map((b) => ix.names.get(b)).find(Boolean);
  return {
    id: netId, name: bitsText(ix, p.bits), width: p.bits.length, src: first ? first.info.src : [],
    driver: { id: n.id, text: endName(ix, n, p) }, count: loads.size,
    loads: [...loads.values()].slice(0, 60).map((l) => ({ id: l.n.id, text: endName(ix, l.n, l.p) })),
  };
}

// Ports, cells and nets whose name or type contains the words typed.
export function search(ix, query, limit = 60) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const out = [];
  for (const n of ix.nodes) {
    const hay = `${n.name} ${n.type}`.toLowerCase();
    if (hay.includes(q)) out.push({ id: n.id, text: n.kind === 'cell' ? pretty(n.name) : pretty(n.name), kind: n.kind === 'cell' ? cellLabel(n.type) : { in: 'input', out: 'output', io: 'in/out' }[n.kind], rank: n.name.toLowerCase() === q ? 0 : n.kind === 'cell' ? (n.hidden ? 4 : 2) : 1 });
  }
  const seen = new Set();
  for (const [b, at] of ix.names) {
    const { info } = at;
    if (info.hide || seen.has(info) || !info.name.toLowerCase().includes(q)) continue;
    seen.add(info);
    const d = ix.driver.get(b);
    if (d && d.n.kind === 'cell') out.push({ id: d.n.id, net: `${d.n.id}|${d.p.name}`, text: pretty(info.name), kind: info.width > 1 ? `net, ${info.width} bits` : 'net', rank: info.name.toLowerCase() === q ? 0 : 3 });
  }
  return out.sort((a, b) => a.rank - b.rank || a.text.length - b.text.length).slice(0, limit);
}
