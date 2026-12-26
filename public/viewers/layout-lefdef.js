// LEF (cell library: outlines, pins, blockages) and DEF (a placed and routed
// block that names those cells) into the same layout database as GDSII.
//
// Both are plain text made of words, with ';' ending a statement. LEF counts in
// micrometres, DEF in its own integer units.
import { LayoutBuilder, pathOutline } from './layout-geom.js';

// A file that is still being written, or damaged in one place, is shown as far
// as it goes: these are the errors that mean that.
class Broken extends Error {}
const CUT = 'The file ends in the middle of a statement; showing what came before.';
const broken = (w, what) => new Broken(w === null ? CUT : `${what} \u201c${String(w).slice(0, 40)}\u201d`);
const readable = (e) => (e.message === CUT ? CUT : `The file is damaged (${e.message}); showing what came before.`);

class Words {
  constructor(text, progress) { this.s = text; this.p = 0; this.n = text.length; this.back = []; this.progress = progress; this.tick = 0; }
  // -> the next word, or null at the end
  next() {
    if (this.back.length) return this.back.pop();
    const { s, n } = this;
    let p = this.p;
    for (;;) {
      let c = 0;
      while (p < n && (c = s.charCodeAt(p)) <= 32) p++;
      if (p >= n) { this.p = p; return null; }
      if (c !== 35) break; // '#': a comment
      while (p < n && s.charCodeAt(p) !== 10) p++;
    }
    if ((++this.tick & 0xfffff) === 0 && this.progress) this.progress(p / n);
    const from = p;
    if (s.charCodeAt(p) === 34) { // a quoted string
      p++;
      while (p < n && s.charCodeAt(p) !== 34) p++;
      this.p = p + 1;
      return s.slice(from + 1, p);
    }
    while (p < n && s.charCodeAt(p) > 32) p++;
    // ';' and brackets are sometimes glued to the word before them.
    if (p - from > 1) {
      if (s.charCodeAt(from) === 40) p = from + 1;
      else for (let c = s.charCodeAt(p - 1); p - from > 1 && (c === 59 || c === 41); c = s.charCodeAt(p - 1)) p--;
    }
    this.p = p;
    return s.slice(from, p);
  }
  unread(w) { if (w !== null) this.back.push(w); }
  peek() { const w = this.next(); this.unread(w); return w; }
  num() { const w = this.next(), v = Number(w); if (w === null || !Number.isFinite(v)) throw broken(w, 'a number was expected, not'); return v; }
  skip() { let w; do w = this.next(); while (w !== null && w !== ';'); }
  // the words up to ';'
  rest() { const out = []; for (;;) { const w = this.next(); if (w === null || w === ';') return out; if (out.length < 1e6) out.push(w); } }
}

const isNum = (w) => w !== null && w !== undefined && w !== '' && Number.isFinite(Number(w));

// A via given by numbers instead of shapes: an array of cuts between two plates.
// -> [[layer, [x0, y0, x1, y1]], …], cuts first
const GEN = { CUTSIZE: 'cut', LAYERS: 'layers', CUTSPACING: 'space', ENCLOSURE: 'enc', ROWCOL: 'rc', ORIGIN: 'org', OFFSET: 'off' };
function viaRects(g) {
  const out = [];
  if (!g.layers || g.layers.length < 3 || !g.cut) return out;
  const [r, c] = g.rc || [1, 1], sp = g.space || [0, 0], o = g.org || [0, 0], e = g.enc || [0, 0, 0, 0], f = g.off || [0, 0, 0, 0];
  if (!(r * c <= 1e5) || ![...g.cut, ...sp, ...o, ...e, ...f].every(Number.isFinite)) return out;
  const W = c * g.cut[0] + (c - 1) * sp[0], H = r * g.cut[1] + (r - 1) * sp[1], x0 = o[0] - W / 2, y0 = o[1] - H / 2;
  for (let j = 0; j < r; j++) for (let i = 0; i < c; i++) { const x = x0 + i * (g.cut[0] + sp[0]), y = y0 + j * (g.cut[1] + sp[1]); out.push([g.layers[1], [x, y, x + g.cut[0], y + g.cut[1]]]); }
  for (const [layer, k] of [[g.layers[0], 0], [g.layers[2], 2]]) out.push([layer, [x0 - e[k] + f[k], y0 - e[k + 1] + f[k + 1], x0 + W + e[k] + f[k], y0 + H + e[k + 1] + f[k + 1]]]);
  return out;
}

// ---- LEF -------------------------------------------------------------------

// Several LEF files (technology, cells) add up to one library.
export class Lef {
  constructor() {
    this.layers = new Map(); // name -> { type, width, order }
    this.vias = new Map(); // name -> [{ layer, rects: [[x0,y0,x1,y1]], polys }]
    this.sites = new Map();
    this.rules = new Map(); // nondefault rule -> layer -> width
    this.macros = new Map(); // name -> { size, origin, cls, pins, obs }
    this.units = 0;
    this.notes = [];
  }
  add(text, progress) {
    const w = new Words(text, progress);
    try { this._read(w); } catch (e) { if (!(e instanceof Broken)) throw e; this.notes.push(readable(e)); }
    return this;
  }
  _read(w) {
    for (let t = w.next(); t !== null; t = w.next()) {
      if (t === 'LAYER') this._layer(w);
      else if (t === 'VIA') this._via(w);
      else if (t === 'SITE') this._site(w);
      else if (t === 'MACRO') this._macro(w);
      else if (t === 'UNITS') { while ((t = w.next()) !== null && t !== 'END') { if (t === 'DATABASE') { w.next(); this.units = w.num(); } w.skip(); } w.next(); } else if (t === 'PROPERTYDEFINITIONS') { while ((t = w.next()) !== null && t !== 'END') w.skip(); w.next(); } else if (t === 'SPACING' || t === 'IRDROP' || t === 'NOISETABLE' || t === 'CORRECTIONTABLE' || t === 'ARRAY' || t === 'VIARULE') this._block(w, t);
      else if (t === 'NONDEFAULTRULE') this._rule(w);
      else if (t === 'END') { w.next(); } else w.skip();
    }
  }
  // Skip "X name … END name" (or "X … END X").
  _block(w, kind) {
    const named = kind === 'VIARULE' || kind === 'NONDEFAULTRULE' || kind === 'ARRAY' || kind === 'NOISETABLE' || kind === 'CORRECTIONTABLE';
    const name = named ? w.next() : kind;
    for (let t = w.next(); t !== null; t = w.next()) if (t === 'END' && w.peek() === name) { w.next(); return; }
  }
  _layer(w) {
    const name = w.next(), l = { type: '', width: 0, order: this.layers.size };
    for (let t = w.next(); t !== null; t = w.next()) {
      if (t === 'END') { const e = w.next(); if (e === name) break; continue; }
      if (t === 'TYPE') l.type = w.next();
      else if (t === 'WIDTH' && !l.width && isNum(w.peek())) l.width = w.num();
      if (t !== ';') w.skip();
    }
    if (!this.layers.has(name)) this.layers.set(name, l);
  }
  // Wider wires for some nets (clocks): only the widths matter here.
  _rule(w) {
    const name = w.next(), widths = new Map();
    let layer = null;
    for (let t = w.next(); t !== null; t = w.next()) {
      if (t === 'END') { if (w.next() === name) break; layer = null; continue; }
      if (t === 'LAYER') { layer = w.next(); continue; } // no ';' here
      if (t === 'VIA') { const v = w.next(); this.vias.set(v, this._shapes(w, (x) => x === 'END')); w.next(); continue; }
      if (t === 'WIDTH' && layer !== null && isNum(w.peek())) widths.set(layer, w.num());
      if (t !== ';') w.skip();
    }
    this.rules.set(name, widths);
  }
  _site(w) {
    const name = w.next(), s = { w: 0, h: 0 };
    for (let t = w.next(); t !== null; t = w.next()) {
      if (t === 'END') { if (w.next() === name) break; continue; }
      if (t === 'SIZE') { s.w = w.num(); w.next(); s.h = w.num(); }
      if (t !== ';') w.skip();
    }
    this.sites.set(name, s);
  }
  _via(w) {
    const name = w.next(), v = this._shapes(w, (t) => t === 'END');
    if (w.peek() === name) w.next();
    this.vias.set(name, v);
  }
  // LAYER / RECT / POLYGON / PATH / VIA statements until end(word).
  _shapes(w, end) {
    const out = [];
    let cur = null, width = 0, g = null;
    const words = () => w.rest().filter((x) => x !== '(' && x !== ')');
    for (let t = w.next(); t !== null; t = w.next()) {
      if (end(t)) break;
      if (t === 'VIARULE') { g = {}; w.skip(); continue; }
      if (g && GEN[t]) { const v = words(); g[GEN[t]] = t === 'LAYERS' ? v : v.map(Number); continue; }
      if (t === 'DEFAULT' || t === 'TOPOFSTACKONLY' || t === 'GENERATED') continue; // flags without a ';'
      if (t === 'LAYER') { cur = { layer: w.next(), rects: [], polys: [], paths: [], vias: [] }; width = 0; out.push(cur); w.skip(); } else if (t === 'WIDTH') { width = w.num(); w.skip(); } else if (t === 'RECT' || t === 'POLYGON' || t === 'PATH') {
        let v = words(), step = null;
        if (v[0] === 'MASK') v = v.slice(2);
        if (v[0] === 'ITERATE') v = v.slice(1);
        const k = v.indexOf('DO');
        if (k >= 0) { step = { nx: +v[k + 1], ny: +v[k + 3], dx: +v[k + 5], dy: +v[k + 6] }; v = v.slice(0, k); }
        v = v.map(Number);
        if (!cur || v.some((x) => !Number.isFinite(x))) continue;
        const copies = step && step.nx * step.ny < 1e5 ? step : { nx: 1, ny: 1, dx: 0, dy: 0 };
        for (let j = 0; j < copies.ny; j++) {
          for (let i = 0; i < copies.nx; i++) {
            const c = v.map((x, q) => x + (q % 2 ? j * copies.dy : i * copies.dx));
            if (t === 'RECT') { if (c.length >= 4) cur.rects.push(c.slice(0, 4)); } else if (t === 'POLYGON') cur.polys.push(c);
            else cur.paths.push({ width, xy: c });
          }
        }
      } else if (t === 'VIA') {
        const v = words();
        const k = v[0] === 'MASK' ? 2 : v[0] === 'ITERATE' ? 1 : 0;
        if (cur && isNum(v[k]) && v[k + 2]) cur.vias.push({ x: +v[k], y: +v[k + 1], name: v[k + 2] });
      } else if (t !== ';') w.skip();
    }
    if (g) for (const [layer, r] of viaRects(g)) out.push({ layer, rects: [r], polys: [], paths: [], vias: [] });
    return out;
  }
  _macro(w) {
    const name = w.next();
    const m = { size: [0, 0], origin: [0, 0], cls: '', pins: [], obs: [] };
    this.macros.set(name, m); // now, so a file cut short still shows it
    for (let t = w.next(); t !== null; t = w.next()) {
      if (t === 'END') { const e = w.next(); if (e === name) break; w.unread(e); continue; }
      if (t === 'PIN') {
        const pin = { name: w.next(), dir: '', use: '', ports: [] };
        m.pins.push(pin);
        for (let u = w.next(); u !== null; u = w.next()) {
          if (u === 'END') { const e = w.next(); if (e === pin.name) break; w.unread(e); continue; }
          if (u === 'PORT') pin.ports.push(...this._shapes(w, (x) => x === 'END'));
          else if (u === 'DIRECTION') { pin.dir = w.next(); w.skip(); } else if (u === 'USE') { pin.use = w.next(); w.skip(); } else if (u !== ';') w.skip();
        }
      } else if (t === 'OBS') m.obs.push(...this._shapes(w, (x) => x === 'END'));
      else if (t === 'SIZE') { m.size[0] = w.num(); w.next(); m.size[1] = w.num(); w.skip(); } else if (t === 'ORIGIN') { m.origin = [w.num(), w.num()]; w.skip(); } else if (t === 'CLASS') m.cls = w.rest().join(' ');
      else if (t === 'DENSITY') { while ((t = w.next()) !== null && t !== 'END') if (t !== ';') w.skip(); } else if (t !== ';') w.skip();
    }
  }
}

// Layers are named here, not numbered. One LEF/DEF layer is shown as several
// (wires, power, pins, blockages) so each can be switched off.
const PURPOSE = { '': 0, power: 1, pin: 2, blockage: 3, fill: 4 };
class Names {
  constructor(lb, lef) { this.lb = lb; this.lef = lef; this.num = new Map(); if (lef) for (const n of lef.layers.keys()) this.of(n); }
  of(name) { let i = this.num.get(name); if (i === undefined) { i = this.num.size + 1; this.num.set(name, i); } return i; }
  layer(name, purpose = '') {
    const li = this.lb.layer(this.of(name), PURPOSE[purpose], purpose ? `${name} ${purpose}` : name);
    const l = this.lb.layers[li];
    l.base = name; l.purpose = purpose; l.text = true;
    return li;
  }
  special(name, n) { const li = this.lb.layer(0, n, name); this.lb.layers[li].special = true; this.lb.layers[li].text = true; return li; }
}

function drawShapes(lb, names, ci, groups, purpose, k, dx, dy, viaCell) {
  let best = null;
  const X = (v) => Math.round((v + dx) * k), Y = (v) => Math.round((v + dy) * k);
  for (const g of groups) {
    if (g.layer === 'OVERLAP') continue;
    const li = names.layer(g.layer, purpose);
    for (const r of g.rects) {
      lb.rect(ci, li, X(r[0]), Y(r[1]), X(r[2]), Y(r[3]));
      const a = Math.abs((r[2] - r[0]) * (r[3] - r[1]));
      if (!best || a > best.a) best = { a, li, x: X((r[0] + r[2]) / 2), y: Y((r[1] + r[3]) / 2) };
    }
    for (const p of g.polys) { lb.poly(ci, li, p.map((v, i) => (i % 2 ? Y(v) : X(v)))); if (!best) best = { a: 0, li, x: X(p[0]), y: Y(p[1]) }; }
    for (const p of g.paths || []) {
      const xy = p.xy.map((v, i) => (i % 2 ? Y(v) : X(v)));
      const w = p.width || (names.lef && names.lef.layers.has(g.layer) ? names.lef.layers.get(g.layer).width : 0);
      if (w) { const o = pathOutline(xy, w * k / 2, w * k / 2, w * k / 2); if (o) lb.poly(ci, li, o); } else lb.wire(ci, li, xy);
    }
    if (viaCell) for (const v of g.vias || []) { const c = viaCell(v.name); if (c >= 0) lb.ref(ci, c, X(v.x), Y(v.y), lb.matrix(1, 0, 0, 1)); }
  }
  return best;
}

// k: dbu per micrometre
function buildMacros(lb, names, lef, k, wanted) {
  const viaCell = lefVias(lb, names, lef, k);
  const outline = names.special('Cell outline', 1);
  for (const [name, m] of lef.macros) {
    if (wanted && !wanted.has(name)) continue;
    const ci = lb.cell(name);
    const c = lb.cells[ci];
    c.defined = true; c.kind = 'macro';
    c.size = [Math.round(m.size[0] * k), Math.round(m.size[1] * k)]; // pins may stick out of it
    const [ox, oy] = m.origin;
    lb.rect(ci, outline, 0, 0, Math.round(m.size[0] * k), Math.round(m.size[1] * k));
    drawShapes(lb, names, ci, m.obs, 'blockage', k, ox, oy, viaCell);
    for (const pin of m.pins) {
      const at = drawShapes(lb, names, ci, pin.ports, 'pin', k, ox, oy, viaCell);
      if (at) lb.label(ci, at.li, at.x, at.y, pin.name);
    }
  }
}
function lefVias(lb, names, lef, k) {
  return (name) => {
    const v = lef.vias.get(name);
    if (!v) return -1;
    const id = 'via ' + name;
    if (lb.cellIx.has(id)) return lb.cellIx.get(id);
    const ci = lb.cell(id);
    lb.cells[ci].defined = true; lb.cells[ci].kind = 'via';
    drawShapes(lb, names, ci, v, '', k, 0, 0, null);
    return ci;
  };
}

export function parseLef(text, progress) {
  const lef = new Lef().add(text, progress);
  if (!lef.macros.size) throw Object.assign(new Error(lef.layers.size ? 'This LEF file only has technology rules (no cells to draw).' : 'No cells found in this LEF file.'), { useSource: true });
  const k = lef.units || 1000;
  const lb = new LayoutBuilder(1 / k);
  lef.notes.forEach((n) => lb.note(n));
  buildMacros(lb, new Names(lb, lef), lef, k, null);
  const lay = lb.finish();
  lay.kind = 'LEF';
  lay.info = lefInfo(lef);
  return lay;
}
// What the cell list can say about a macro beyond its shapes.
function lefInfo(lef) {
  const o = { __proto__: null };
  for (const [n, m] of lef.macros) o[n] = `${m.cls || 'macro'} · ${m.pins.length} pin${m.pins.length === 1 ? '' : 's'}`;
  return o;
}

// ---- DEF -------------------------------------------------------------------

const ORIENT = { __proto__: null, // -> rotation, mirror (y -> -y first), as in LEF/DEF
  N: [1, 0, 0, 1], S: [-1, 0, 0, -1], W: [0, 1, -1, 0], E: [0, -1, 1, 0],
  FN: [-1, 0, 0, 1], FS: [1, 0, 0, -1], FW: [0, 1, 1, 0], FE: [0, -1, -1, 0],
};
const PLACED = new Set(['PLACED', 'FIXED', 'COVER']);

// lefs: the texts of LEF files next to the DEF (may be empty).
export function parseDef(text, lefs = [], progress) {
  const w = new Words(text, progress);
  const lef = new Lef();
  for (const t of lefs) lef.add(t);
  let units = 0, design = '';
  // The units have to be known before the first shape; they are in the header.
  const um = /\bUNITS\s+DISTANCE\s+MICRONS\s+(\d+)/.exec(text.slice(0, 200000));
  units = (um && Number(um[1])) || 1000;
  const lb = new LayoutBuilder(1 / units);
  lef.notes.slice(0, 1).forEach((n) => lb.note(`In a .lef file next to it: ${n}`));
  const names = new Names(lb, lef);
  const dm = /(?:^|\n)\s*DESIGN\s+(\S+)/.exec(text.slice(0, 200000));
  design = dm ? dm[1] : 'design';
  const top = lb._newCell(design);
  lb.cells[top].defined = true;
  const L = { die: names.special('Die area', 0) };
  const rows = [], comps = [], defVias = new Map(), est = new Map();
  const rules = new Map(); // nondefault rule -> layer -> width, in DEF units
  for (const [n, m] of lef.rules) rules.set(n, new Map([...m].map(([l, v]) => [l, Math.round(v * units)])));
  const viaFromLef = lefVias(lb, names, lef, units);
  const ident = () => lb.matrix(1, 0, 0, 1);
  const stats = { components: 0, unplaced: 0, nets: 0, pins: 0, pinsPlaced: 0, rows: 0, routed: 0 };
  let noWidth = false, known = false, whole = false, said = 0;
  const warnVia = new Set();
  const viaCell = (name) => {
    if (defVias.has(name)) return defVias.get(name);
    const c = viaFromLef(name);
    if (c < 0 && warnVia.size < 1e5) warnVia.add(name);
    return c;
  };
  // "( x y )" with '*' = same as before; x,y already past '('
  const point = (last) => {
    const a = w.next(), b = w.next();
    if (a === null || b === null) throw broken(null);
    let e = w.next(), ext = null;
    if (e !== ')') { ext = Number(e); e = w.next(); }
    const x = a === '*' ? last[0] : Number(a), y = b === '*' ? last[1] : Number(b);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw broken(Number.isFinite(x) ? b : a, 'a coordinate was expected, not');
    return [x, y, ext];
  };
  const points = () => { const out = []; let last = [0, 0]; while (w.peek() === '(') { w.next(); last = point(last); out.push(last[0], last[1]); } return out; };
  const area = (li, xy, ci = top) => { if (xy.length === 4) lb.rect(ci, li, xy[0], xy[1], xy[2], xy[3]); else lb.poly(ci, li, xy); };

  try { read(); } catch (e) { if (!(e instanceof Broken) || !known) throw e; lb.note(readable(e)); whole = true; }
  function read() {
    for (let t = w.next(); t !== null; t = w.next()) {
      switch (t) {
        case ';': break;
        case 'DIEAREA': { known = true; { const d = points(); area(L.die, d); if (d.length === 4) lb.cells[top].size = [Math.abs(d[2] - d[0]), Math.abs(d[3] - d[1])]; } w.skip(); break; }
        case 'ROW': {
          w.next(); // name
          const site = w.next(), x = w.num(), y = w.num(), o = w.next() || 'N';
          let nx = 1, ny = 1, sx = 0, sy = 0;
          for (const r = w.rest(); r.length;) { const q = r.shift(); if (q === 'DO') { nx = +r.shift(); r.shift(); ny = +r.shift(); } else if (q === 'STEP') { sx = +r.shift(); sy = +r.shift(); } }
          rows.push({ site, x, y, o, nx, ny, sx, sy });
          break;
        }
        case 'VIAS': section(viaDef); break;
        case 'COMPONENTS': known = true; said = Number(w.peek()) || 0; section(component); break;
        case 'PINS': section(pin); break;
        case 'BLOCKAGES': section(blockage); break;
        case 'FILLS': section(fill); break;
        case 'SPECIALNETS': section((n) => net(n, true)); break;
        case 'NETS': section((n) => net(n, false)); break;
        case 'NONDEFAULTRULES': section(ndr); break;
        case 'REGIONS': case 'SCANCHAINS': case 'GROUPS': case 'STYLES': case 'SLOTS': case 'PINPROPERTIES': case 'EXTENSIONS': case 'PROPERTYDEFINITIONS': case 'IOTIMINGS': case 'PARTITIONS': case 'CONSTRAINTS': case 'ASSERTIONS': {
          for (let u = w.next(); u !== null; u = w.next()) if (u === 'END' && w.peek() === t) { w.next(); break; }
          break;
        }
        case 'END': if (w.next() === 'DESIGN') whole = true; break;
        default: w.skip();
      }
    }
  }
  if (!known) throw Object.assign(new Error('No die area or components found in this DEF file.'), { useSource: true });
  const count = (n, one) => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;
  if (!whole) {
    const of = said > stats.components ? ` It says it has ${count(said, 'cell')}; ${stats.components.toLocaleString('en-US')} are here.` : '';
    lb.note(`The file stops before its end (no END DESIGN): it is cut off, or still being written.${of}`);
  }
  finishRows();
  finishComponents();
  if (stats.unplaced) lb.note(stats.unplaced === stats.components ? `The cells in this file are not placed yet, so only the outline ${stats.pinsPlaced ? 'and pins are' : 'is'} drawn.` : `${count(stats.unplaced, 'cell')} ${stats.unplaced === 1 ? 'is' : 'are'} not placed yet and not drawn.`);
  if (noWidth) lb.note('Signal wires are drawn as thin lines: put the technology .lef next to this file to see their width.');
  if (warnVia.size) lb.note(`${warnVia.size} via type${warnVia.size === 1 ? ' is' : 's are'} not defined here and left out.`);
  const lay = lb.finish();
  lay.kind = 'DEF';
  lay.tops = [top];
  lay.missing = [];
  lay.cells[lay.tops[0]].insts = comps.map((c) => c.name);
  lay.stats = stats;
  return lay;

  // "SECTION n ; - item … ; - item … ; END SECTION"
  function section(item) {
    w.skip();
    for (let t = w.next(); t !== null; t = w.next()) {
      if (t === '-') item(w.next());
      else if (t === 'END') { w.next(); return; } else if (t !== ';') w.skip();
    }
  }
  function viaDef(name) {
    const ci = lb.cell('via ' + name);
    lb.cells[ci].defined = true; lb.cells[ci].kind = 'via';
    defVias.set(name, ci);
    const g = {};
    for (let t = w.next(); t !== null && t !== ';'; t = w.next()) {
      if (t !== '+') continue;
      const k = w.next();
      if (k === 'RECT' || k === 'POLYGON') {
        const layer = w.next();
        if (w.peek() === '+') { w.next(); w.next(); w.next(); } // + MASK n
        const xy = points();
        area(names.layer(layer), xy, ci);
      } else if (k === 'LAYERS') g.layers = [w.next(), w.next(), w.next()];
      else if (k === 'CUTSIZE') g.cut = [w.num(), w.num()];
      else if (k === 'CUTSPACING') g.space = [w.num(), w.num()];
      else if (k === 'ENCLOSURE') g.enc = [w.num(), w.num(), w.num(), w.num()];
      else if (k === 'ROWCOL') g.rc = [w.num(), w.num()];
      else if (k === 'ORIGIN') g.org = [w.num(), w.num()];
      else if (k === 'OFFSET') g.off = [w.num(), w.num(), w.num(), w.num()];
    }
    for (const [layer, q] of viaRects(g)) lb.rect(ci, names.layer(layer), ...q.map(Math.round));
  }
  function ndr(name) {
    const widths = new Map();
    for (let t = w.next(); t !== null && t !== ';'; t = w.next()) if (t === 'LAYER') { const layer = w.next(); if (w.peek() === 'WIDTH') { w.next(); widths.set(layer, w.num()); } }
    rules.set(name, widths);
  }
  function component(name) {
    const macro = w.next();
    let at = null, t = w.next();
    for (; t !== null && t !== ';'; t = w.next()) {
      if (PLACED.has(t) && w.peek() === '(') { w.next(); const p = point([0, 0]); at = { x: p[0], y: p[1], o: w.next() }; }
    }
    if (t === null && !at) return; // the file ends within it
    stats.components++;
    if (at) comps.push({ name, macro, ...at }); else stats.unplaced++;
  }
  function pin(name) {
    stats.pins++;
    let ports = [{ shapes: [], at: null }];
    let p = ports[0];
    for (let t = w.next(); t !== null && t !== ';'; t = w.next()) {
      if (t !== '+') continue;
      const k = w.next();
      if (k === 'PORT') { p = { shapes: [], at: null }; ports.push(p); } else if (k === 'LAYER' || k === 'POLYGON') {
        const layer = w.next();
        while (w.peek() !== '(' && w.peek() !== null && w.peek() !== ';' && w.peek() !== '+') w.next(); // MASK, SPACING, DESIGNRULEWIDTH
        p.shapes.push({ layer, xy: points() });
      } else if (k === 'VIA') { const v = w.next(); if (w.peek() === '(') p.shapes.push({ via: v, xy: points() }); } else if (PLACED.has(k) && w.peek() === '(') { w.next(); const q = point([0, 0]); p.at = [q[0], q[1], w.next()]; }
    }
    ports = ports.filter((q) => q.shapes.length);
    let labelled = false;
    if (ports.length && (ports[0].at || ports.some((q) => q.at))) stats.pinsPlaced++;
    for (const q of ports) {
      const at = q.at || (ports[0].at) || [0, 0, 'N'], m = ORIENT[at[2]] || ORIENT.N;
      for (const s of q.shapes) {
        const xy = s.xy.map((v, i) => (i % 2 ? m[1] * s.xy[i - 1] + m[3] * v + at[1] : m[0] * v + m[2] * s.xy[i + 1] + at[0]));
        if (s.via) { const c = viaCell(s.via); if (c >= 0) lb.ref(top, c, xy[0], xy[1], lb.matrix(...m)); continue; }
        const li = names.layer(s.layer, 'pin');
        area(li, xy);
        if (!labelled) { labelled = true; const n = xy.length / 2; let x = 0, y = 0; for (let i = 0; i < xy.length; i += 2) { x += xy[i] / n; y += xy[i + 1] / n; } lb.label(top, li, Math.round(x), Math.round(y), name); }
      }
    }
  }
  function shapesUntilSemi(layerWord, li0) {
    let li = li0;
    for (let t = layerWord; t !== null && t !== ';'; t = w.next()) {
      if (t === 'LAYER') li = names.layer(w.next(), 'blockage');
      else if (t === 'PLACEMENT') li = names.special('Placement blockage', 3);
      else if (t === 'RECT' && li !== null) area(li, points());
      else if (t === 'POLYGON' && li !== null) area(li, points());
    }
  }
  function blockage(first) { shapesUntilSemi(first, null); }
  function fill(first) {
    let li = null;
    for (let t = first; t !== null && t !== ';'; t = w.next()) {
      if (t === 'LAYER') li = names.layer(w.next(), 'fill');
      else if ((t === 'RECT' || t === 'POLYGON') && li !== null) area(li, points());
      else if (t === 'VIA') { const c = viaCell(w.next()); while (w.peek() === '(') { const p = points(); if (c >= 0) for (let i = 0; i < p.length; i += 2) lb.ref(top, c, p[i], p[i + 1], ident()); } }
    }
  }
  function net(name, special) {
    if (!special) stats.nets++;
    let routed = false, rule = null;
    // "( comp pin )" pairs and properties come first; then the wiring.
    for (let t = w.next(); t !== null && t !== ';'; t = w.next()) {
      if (t !== '+') continue;
      let k = w.next();
      if (k === 'RECT' && special) { const layer = w.next(); if (w.peek() === 'MASK') { w.next(); w.next(); } area(names.layer(layer, 'power'), points()); routed = true; continue; }
      if (k === 'POLYGON' && special) { const layer = w.next(); area(names.layer(layer, 'power'), points()); routed = true; continue; }
      if (k === 'NONDEFAULTRULE') { rule = w.next(); continue; }
      if (k === 'SHIELD') w.next();
      if (k !== 'ROUTED' && k !== 'FIXED' && k !== 'COVER' && k !== 'SHIELD' && k !== 'NOSHIELD') continue;
      routed = true;
      for (;;) { k = wire(w.next(), special, rule); if (k !== 'NEW') break; }
      w.unread(k);
    }
    if (routed && !special) stats.routed++;
  }
  // One wire: "layer [width] ( x y ) ( x y ) via ( x y ) …"; -> the word that ended it.
  function wire(layer, special, rule) {
    const li = names.layer(layer, special ? 'power' : '');
    let width = 0, last = [0, 0], line = [], exts = [];
    if (special) { if (isNum(w.peek())) width = w.num(); } else {
      if (w.peek() === 'TAPER') { w.next(); rule = null; } else if (w.peek() === 'TAPERRULE') { w.next(); rule = w.next(); }
      const l = lef.layers.get(layer);
      width = (rule !== null && rules.has(rule) && rules.get(rule).get(layer)) || (l && l.width ? Math.round(l.width * units) : 0);
      if (!width) noWidth = true;
    }
    const flush = () => {
      if (line.length >= 4) {
        if (!width) lb.wire(top, li, line);
        else {
          const d = special ? 0 : width / 2;
          const o = pathOutline(line, width / 2, exts[0] === null ? d : exts[0], exts[exts.length - 1] === null ? d : exts[exts.length - 1]);
          if (o) lb.poly(top, li, o);
        }
      }
      line = []; exts = [];
    };
    for (let t = w.next(); ; t = w.next()) {
      if (t === null || t === ';' || t === 'NEW') { flush(); return t; }
      if (t === '(') { last = point(last); line.push(last[0], last[1]); exts.push(last[2]); continue; }
      if (t === '+') {
        const k = w.peek();
        if (k === 'SHAPE' || k === 'STYLE' || k === 'MASK') { w.next(); w.next(); continue; }
        flush();
        return '+';
      }
      if (t === 'TAPER') continue;
      if (t === 'TAPERRULE' || t === 'STYLE' || t === 'MASK') { w.next(); continue; }
      if (t === 'VIRTUAL') { flush(); if (w.peek() === '(') { w.next(); last = point(last); line.push(last[0], last[1]); exts.push(null); } continue; }
      if (t === 'RECT') { // ( dx0 dy0 dx1 dy1 ) around the last point
        const v = []; w.next();
        for (let x = w.next(); x !== null && x !== ')'; x = w.next()) v.push(Number(x));
        if (v.length === 4 && v.every(Number.isFinite)) lb.rect(top, li, last[0] + v[0], last[1] + v[1], last[0] + v[2], last[1] + v[3]);
        continue;
      }
      // A via at the last point, maybe rotated, maybe an array.
      let o = 'N', rep = null;
      const nx = w.peek();
      if (nx !== null && ORIENT[nx]) o = w.next();
      if (w.peek() === 'DO') { w.next(); const a = w.num(); w.next(); const b = w.num(); w.next(); const sx = w.num(), sy = w.num(); if (a * b > 1) rep = { nx: a, ny: b, ax: sx, ay: 0, bx: 0, by: sy }; }
      const c = viaCell(t);
      if (c >= 0) lb.ref(top, c, last[0], last[1], lb.matrix(...ORIENT[o]), rep);
      // A via changes the layer only for what a new wire says, so the line goes on.
    }
  }
  // The box a row covers needs the site; without LEF the spacing of rows tells.
  function rowHeight() {
    const ys = [...new Set(rows.filter((r) => r.nx >= r.ny).map((r) => r.y))].sort((a, b) => a - b);
    let h = 0;
    for (let i = 1; i < ys.length; i++) if (!h || ys[i] - ys[i - 1] < h) h = ys[i] - ys[i - 1];
    return h;
  }
  function finishRows() {
    stats.rows = rows.length;
    if (!rows.length) return;
    const li = names.special('Rows', 2), guess = rowHeight();
    for (const r of rows) {
      const s = lef.sites.get(r.site), turned = 'WE'.includes(r.o.slice(-1));
      const sw = s ? Math.round((turned ? s.h : s.w) * units) : 0, sh = s ? Math.round((turned ? s.w : s.h) * units) : 0;
      const W = (r.nx - 1) * (r.sx || sw) + (sw || r.sx), H = (r.ny - 1) * (r.sy || sh) + (sh || (r.ny > 1 ? r.sy : guess));
      if (W > 0 && H > 0) lb.rect(top, li, r.x, r.y, r.x + W, r.y + H); else lb.wire(top, li, [r.x, r.y, r.x + W, r.y + H]);
    }
  }
  function finishComponents() {
    const used = new Set(comps.map((c) => c.macro));
    if (lef.macros.size) buildMacros(lb, names, lef, units, used);
    const unknown = [...used].filter((m) => !lef.macros.has(m));
    if (unknown.length) estimate(unknown, used.size);
    for (const c of comps) {
      const ci = lb.cell(c.macro), m = ORIENT[c.o] || ORIENT.N;
      const L0 = lef.macros.get(c.macro), W = L0 ? Math.round(L0.size[0] * units) : est.get(c.macro).w, H = L0 ? Math.round(L0.size[1] * units) : est.get(c.macro).h;
      // Placement names the lower left corner after turning.
      const dx = Math.min(0, m[0] * W) + Math.min(0, m[2] * H), dy = Math.min(0, m[1] * W) + Math.min(0, m[3] * H);
      lb.ref(top, ci, c.x - dx, c.y - dy, lb.matrix(...m));
    }
  }
  // Without a LEF nobody says how big a cell is. In a placed row the distance to
  // the next cell bounds it, and over all copies of a cell the smallest distance
  // is close to the truth (filled rows abut). No cell reaches past its row's end.
  // While most cells wait for their place, those distances say nothing: then
  // every cell is drawn a few sites wide.
  function estimate(unknown, all) {
    const h = rowHeight() || Math.max(1, Math.round(units));
    const byRow = new Map();
    for (const c of comps) { let r = byRow.get(c.y); if (!r) byRow.set(c.y, (r = [])); r.push(c); }
    const gap = new Map();
    const ends = new Map(); // y -> [from, to] of its rows
    for (const r of rows) if (r.nx > 1 && r.sx > 0) { if (!ends.has(r.y)) ends.set(r.y, []); ends.get(r.y).push([r.x, r.x + r.nx * r.sx]); }
    const least = (c, d) => { if (d > 0 && !(gap.get(c.macro) <= d)) gap.set(c.macro, d); };
    for (const [y, r] of byRow) {
      r.sort((a, b) => a.x - b.x);
      const of = ends.get(y) || [];
      for (let i = 0; i < r.length; i++) {
        if (i + 1 < r.length) least(r[i], r[i + 1].x - r[i].x);
        const row = of.find(([a, b]) => r[i].x >= a && r[i].x < b);
        if (row) least(r[i], row[1] - r[i].x);
      }
    }
    const early = stats.unplaced > stats.components / 2;
    const site = rows.reduce((s, r) => (r.sx > 0 && (!s || r.sx < s) ? r.sx : s), 0);
    const few = site ? Math.min(3 * site, h) : Math.max(1, Math.round(h / 2));
    const li = names.special('Cell outline', 1);
    for (const m of unknown) {
      const e = { w: Math.min(gap.get(m) || h, early ? few : h * 40), h };
      est.set(m, e);
      const ci = lb.cell(m);
      lb.cells[ci].defined = true; lb.cells[ci].kind = 'macro';
      lb.rect(ci, li, 0, 0, e.w, e.h);
    }
    if (early) lb.note(`Most cells are not placed yet, so nothing tells how wide ${unknown.length === all ? 'the cells are' : 'those without a .lef are'}: they are drawn narrow.${unknown.length === all ? ' Put the .lef next to this file to see their real size.' : ''}`);
    else lb.note(unknown.length === all
      ? 'Cell sizes are estimated from the spacing: put the .lef next to this file to see the real cells and pins.'
      : `${unknown.length} cell type${unknown.length === 1 ? ' is' : 's are'} not in the .lef files here; their size is estimated.`);
  }
}
