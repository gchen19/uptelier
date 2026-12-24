// The chip-layout database every reader (GDSII, OASIS, LEF/DEF) fills and the
// rasteriser draws from. Pure data: no DOM, runs in the worker and in tests.
//
// Coordinates are integers in database units (dbu); `um` says how many
// micrometres one is. A cell holds, per layer, boxes, polygons and hairlines in
// flat typed arrays, plus references to other cells. Nothing is flattened: a
// chip with a billion transistors is still only a few thousand distinct shapes.

export const LIMITS = {
  // Numbers held in memory for the geometry. ~320 MB of typed arrays: about
  // what Safari on a phone lets one page have before it kills the tab.
  numbers: 80e6,
  cells: 400000,
  labels: 500000,
};

// A name or label as text: UTF-8 when it is that, else one character per byte
// (the formats say ASCII, the tools write what they like).
export function nameOf(b) {
  let s = '', high = false;
  for (let i = 0; i < b.length; i++) { if (b[i] > 127) high = true; s += String.fromCharCode(b[i]); }
  if (high) try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch (_) { /* not UTF-8 */ }
  return s;
}
export const clipName = (s) => (s.length > 60 ? s.slice(0, 57) + '\u2026' : s);

const tooBig = () => new Error('This layout is too large to open on this device. Export the part you want to look at (for example one block) and open that.');

// A growable Int32Array.
export class Ints {
  constructor(n = 16) { this.a = new Int32Array(n); this.n = 0; }
  room(k) {
    if (this.n + k <= this.a.length) return;
    const b = new Int32Array(Math.max(this.n + k, this.a.length * 2));
    b.set(this.a.subarray(0, this.n));
    this.a = b;
  }
  push(v) { if (this.n === this.a.length) this.room(1); this.a[this.n++] = v; }
  trim() { return this.n === this.a.length ? this.a : this.a.slice(0, this.n); }
}

// The shapes of one layer in one cell.
class Shapes {
  constructor() {
    this.rects = new Ints(); // x0 y0 x1 y1
    this.pts = new Ints(); // x y of every polygon, one after the other
    this.ends = new Ints(4); // where each polygon stops in pts (in points)
    this.wires = new Ints(4); // zero-width paths, same layout
    this.wireEnds = new Ints(4);
  }
}

export class LayoutBuilder {
  constructor(um = 0.001) {
    this.um = um;
    this.layers = []; // { layer, datatype, name, kind }
    this.layerIx = new Map();
    this.cells = [];
    this.cellIx = new Map();
    this.xf = []; // distinct 2x2 transforms: [a, b, c, d]
    this.xfIx = new Map();
    this.reps = [null]; // distinct repetitions; 0 = none
    this.repIx = new Map(); // OASIS uses one repetition for many shapes: keep it once
    this.numbers = 0;
    this.notes = []; // things to tell the user (skipped, repaired)
    this.warned = new Set();
  }
  note(text) { if (!this.warned.has(text)) { this.warned.add(text); this.notes.push(text); } }
  _inRange(x, y) { if (x > 2147483647 || x < -2147483648 || y > 2147483647 || y < -2147483648) throw new Error('This layout has coordinates beyond the 32-bit range, which this viewer cannot draw.'); }
  _count(n) { this.numbers += n; if (this.numbers > LIMITS.numbers) throw tooBig(); }

  layer(layer, datatype, name = '') {
    const key = layer + '/' + datatype;
    let i = this.layerIx.get(key);
    if (i === undefined) {
      i = this.layers.length;
      if (i >= 4096) throw new Error('This layout uses more than 4096 layers.');
      this.layers.push({ layer, datatype, name });
      this.layerIx.set(key, i);
    }
    return i;
  }
  cell(name) {
    let i = this.cellIx.get(name);
    if (i === undefined) { i = this._newCell(name); this.cellIx.set(name, i); }
    return i;
  }
  _newCell(name) {
    if (this.cells.length >= LIMITS.cells) throw tooBig();
    this.cells.push({ name, defined: false, hidden: false, kind: '', by: new Map(), refs: null, labels: [] });
    return this.cells.length - 1;
  }
  shapes(ci, li) {
    const by = this.cells[ci].by;
    let s = by.get(li);
    if (!s) by.set(li, (s = new Shapes()));
    return s;
  }
  rect(ci, li, x0, y0, x1, y1) {
    this._count(4);
    this._inRange(x0, y0); this._inRange(x1, y1);
    const r = this.shapes(ci, li).rects;
    r.room(4);
    const a = r.a;
    let n = r.n;
    a[n++] = x0 < x1 ? x0 : x1; a[n++] = y0 < y1 ? y0 : y1; a[n++] = x0 < x1 ? x1 : x0; a[n++] = y0 < y1 ? y1 : y0;
    r.n = n;
  }
  // xy: flat x,y list without a repeated closing point.
  poly(ci, li, xy, n = xy.length) {
    if (n >= 4 && xy[0] === xy[n - 2] && xy[1] === xy[n - 1]) n -= 2;
    if (n < 6) return;
    if (n === 8) {
      const [a, b, c, d, e, f, g, h] = xy;
      if ((a === c && d === f && e === g && h === b) || (b === d && c === e && f === h && g === a)) { this.rect(ci, li, a, b, e, f); return; }
    }
    this._count(n + 1);
    const s = this.shapes(ci, li);
    s.pts.room(n);
    const p = s.pts.a, at = s.pts.n;
    for (let i = 0; i < n; i += 2) { this._inRange(xy[i], xy[i + 1]); p[at + i] = xy[i]; p[at + i + 1] = xy[i + 1]; }
    s.pts.n = at + n;
    s.ends.push(s.pts.n >> 1);
  }
  wire(ci, li, xy, n = xy.length) {
    if (n < 4) return;
    this._count(n + 1);
    const s = this.shapes(ci, li);
    s.wires.room(n);
    for (let i = 0; i + 1 < n; i += 2) { this._inRange(xy[i], xy[i + 1]); s.wires.a[s.wires.n++] = xy[i]; s.wires.a[s.wires.n++] = xy[i + 1]; }
    s.wireEnds.push(s.wires.n >> 1);
  }
  label(ci, li, x, y, text) {
    if (this.numbers > LIMITS.numbers || (this.nLabels = (this.nLabels || 0) + 1) > LIMITS.labels) { this.note('Some labels are left out: there are too many.'); return; }
    this.cells[ci].labels.push({ li, x, y, text });
  }
  // A cell nobody wrote: one shape that is repeated so often that drawing it as
  // an array beats storing every copy.
  hiddenCell() { const i = this._newCell(''); this.cells[i].hidden = true; this.cells[i].defined = true; return i; }

  // rot in degrees counter-clockwise, applied after the mirror (y -> -y) and the
  // magnification, as in GDSII and OASIS.
  transform(rot = 0, mirror = false, mag = 1) {
    if (!(mag > 1e-6 && mag < 1e6) || !Number.isFinite(rot)) { this.note('Some cells are placed with a scale or angle that makes no sense; it is ignored.'); mag = 1; rot = 0; }
    let r = ((rot % 360) + 360) % 360;
    const q = Math.round(r / 90);
    let c, s;
    if (Math.abs(r - q * 90) < 1e-9) { c = [1, 0, -1, 0][q % 4]; s = [0, 1, 0, -1][q % 4]; } else { r = r * Math.PI / 180; c = Math.cos(r); s = Math.sin(r); }
    const f = mirror ? -1 : 1;
    return this.matrix(c * mag, s * mag, -s * mag * f, c * mag * f);
  }
  matrix(a, b, c, d) {
    const m = [a, b, c, d].map((v) => (v === 0 ? 0 : v)); // -0 -> 0
    const k = m.join(',');
    let i = this.xfIx.get(k);
    if (i === undefined) { i = this.xf.length; this.xf.push(m); this.xfIx.set(k, i); }
    return i;
  }
  // rep: null | { nx, ny, ax, ay, bx, by } (a lattice) | { offs: Int32Array } (x,y …)
  ref(ci, child, x, y, xf = 0, rep = null) {
    this._count(5);
    this._inRange(x, y);
    const c = this.cells[ci];
    if (!c.refs) c.refs = new Ints(16);
    let ri = 0;
    if (rep) {
      ri = this.repIx.get(rep);
      if (ri === undefined) {
        const b = repBox(rep);
        this._inRange(b[0], b[1]); this._inRange(b[2], b[3]);
        ri = this.reps.length; this.reps.push(rep); this.repIx.set(rep, ri);
        if (rep.offs) this._count(rep.offs.length);
      }
    }
    const r = c.refs;
    r.room(5);
    r.a[r.n++] = child; r.a[r.n++] = x; r.a[r.n++] = y; r.a[r.n++] = xf; r.a[r.n++] = ri;
  }
  finish() { return finish(this); }
}

export function repCount(rep) { return !rep ? 1 : rep.offs ? rep.offs.length / 2 : rep.nx * rep.ny; }

// The box a repetition's origins cover.
export function repBox(rep) {
  if (!rep) return [0, 0, 0, 0];
  let x0 = 0, y0 = 0, x1 = 0, y1 = 0;
  const add = (x, y) => { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; };
  if (rep.offs) {
    x0 = y0 = Infinity; x1 = y1 = -Infinity;
    for (let i = 0; i < rep.offs.length; i += 2) add(rep.offs[i], rep.offs[i + 1]);
    return [x0, y0, x1, y1];
  }
  const ax = rep.ax * (rep.nx - 1), ay = rep.ay * (rep.nx - 1), bx = rep.bx * (rep.ny - 1), by = rep.by * (rep.ny - 1);
  add(ax, ay); add(bx, by); add(ax + bx, ay + by);
  return [x0, y0, x1, y1];
}

export const emptyBox = () => [Infinity, Infinity, -Infinity, -Infinity];
export const grow = (b, x0, y0, x1, y1) => { if (x0 < b[0]) b[0] = x0; if (y0 < b[1]) b[1] = y0; if (x1 > b[2]) b[2] = x1; if (y1 > b[3]) b[3] = y1; };

// A child's box as its parent sees it (all copies of a repetition together).
export function placeBox(b, m, x, y, rb) {
  const [a, c, d, e] = m; // x' = a x + d y, y' = c x + e y
  const ax = a * b[0], ax1 = a * b[2], dy = d * b[1], dy1 = d * b[3];
  const cx = c * b[0], cx1 = c * b[2], ey = e * b[1], ey1 = e * b[3];
  return [
    Math.min(ax, ax1) + Math.min(dy, dy1) + x + rb[0], Math.min(cx, cx1) + Math.min(ey, ey1) + y + rb[1],
    Math.max(ax, ax1) + Math.max(dy, dy1) + x + rb[2], Math.max(cx, cx1) + Math.max(ey, ey1) + y + rb[3],
  ];
}

const FAR = 2 ** 40; // dbu
const NOWHERE = -2147483648;
const int = (v) => Math.max(-2147483647, Math.min(2147483647, v));

function finish(bld) {
  if (!bld.xf.length) bld.matrix(1, 0, 0, 1);
  const repBoxes = bld.reps.map(repBox);
  const cells = bld.cells.map((c) => {
    const layers = [];
    for (const [li, s] of c.by) {
      const box = emptyBox();
      const rects = s.rects.trim(), pts = s.pts.trim(), ends = s.ends.trim(), wires = s.wires.trim(), wireEnds = s.wireEnds.trim();
      for (let i = 0; i < rects.length; i += 4) grow(box, rects[i], rects[i + 1], rects[i + 2], rects[i + 3]);
      // Each polygon's own box, so most of them are skipped without a look at
      // their points.
      const boxes = new Int32Array(ends.length * 4);
      for (let i = 0, p = 0; i < ends.length; i++) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (; p < ends[i]; p++) {
          const x = pts[p * 2], y = pts[p * 2 + 1];
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
        boxes[i * 4] = x0; boxes[i * 4 + 1] = y0; boxes[i * 4 + 2] = x1; boxes[i * 4 + 3] = y1;
        grow(box, x0, y0, x1, y1);
      }
      for (let i = 0; i < wires.length; i += 2) grow(box, wires[i], wires[i + 1], wires[i], wires[i + 1]);
      if (box[0] <= box[2]) layers.push({ li, box, rects, pts, ends, boxes, wires, wireEnds, count: rects.length / 4 + ends.length + wireEnds.length });
    }
    return {
      name: c.name, size: c.size || null, kind: c.kind, hidden: c.hidden, defined: c.defined || layers.length > 0 || !!c.refs, layers, labels: c.labels,
      refs: c.refs ? c.refs.trim() : new Int32Array(0),
      // What each reference covers here, for cells with so many that looking
      // at each one's child would take longer than drawing.
      rbox: c.refs && c.refs.n > 2500 ? new Int32Array(c.refs.n / 5 * 4).fill(NOWHERE) : null,
      sub: null, box: null, texts: c.labels.length > 0, flat: 0, depth: 0, used: false, loose: false,
    };
  });
  bld.cells = []; bld.cellIx = new Map(); bld.repIx = new Map();

  // Bottom-up: what each cell covers per layer with everything under it. A cell
  // that contains itself is broken data; that one reference is dropped.
  const state = new Uint8Array(cells.length), order = []; // 1 = being visited, 2 = done
  const visit = (root) => {
    const stack = [[root, 0]];
    state[root] = 1;
    while (stack.length) {
      const top = stack[stack.length - 1], c = cells[top[0]], refs = c.refs;
      let down = -1;
      while (top[1] < refs.length) {
        const k = refs[top[1]];
        if (state[k] === 0) { down = k; break; }
        if (state[k] === 1) { refs[top[1]] = -1; bld.note(`Cell ${clipName(c.name) || '?'} contains itself; that reference is left out.`); }
        top[1] += 5;
      }
      if (down >= 0) { state[down] = 1; stack.push([down, 0]); continue; }
      settle(c);
      state[top[0]] = 2;
      order.push(top[0]);
      stack.pop();
    }
  };
  const settle = (c) => {
    const sub = new Map();
    let flat = 0, depth = 0;
    const add = (li, b) => { const s = sub.get(li); if (s) grow(s, b[0], b[1], b[2], b[3]); else sub.set(li, b.slice()); };
    for (const l of c.layers) { add(l.li, l.box); flat += l.count; }
    const box = emptyBox();
    for (const l of c.layers) grow(box, ...l.box);
    for (const t of c.labels) grow(box, t.x, t.y, t.x, t.y);
    const r = c.refs;
    for (let i = 0; i < r.length; i += 5) {
      if (r[i] < 0) continue;
      const k = cells[r[i]];
      k.used = true;
      if (!k.box) continue;
      const m = bld.xf[r[i + 3]], rb = repBoxes[r[i + 4]], n = repCount(bld.reps[r[i + 4]]);
      const b = placeBox(k.box, m, r[i + 1], r[i + 2], rb);
      if (!(b[0] > -FAR && b[1] > -FAR && b[2] < FAR && b[3] < FAR)) { r[i] = -1; bld.note(`Some copies of cell ${clipName(k.name) || '?'} lie far outside the chip and are left out.`); continue; }
      flat += k.flat * n;
      if (k.texts) c.texts = true;
      if (!k.hidden && k.depth + 1 > depth) depth = k.depth + 1;
      if (k.sub.length > 1) for (const s of k.sub) add(s.li, placeBox(s.box, m, r[i + 1], r[i + 2], rb));
      else if (k.sub.length) add(k.sub[0].li, placeBox(k.sub[0].box, m, r[i + 1], r[i + 2], rb));
      grow(box, b[0], b[1], b[2], b[3]);
      if (c.rbox) { const q = i / 5 * 4; c.rbox[q] = int(Math.floor(b[0])); c.rbox[q + 1] = int(Math.floor(b[1])); c.rbox[q + 2] = int(Math.ceil(b[2])); c.rbox[q + 3] = int(Math.ceil(b[3])); }
      if (k.loose || (m[0] && m[1])) c.loose = true; // the box of a rotated box: a little too large
    }
    c.sub = [...sub].map(([li, b]) => ({ li, box: b }));
    c.box = box[0] <= box[2] ? box : null;
    c.flat = flat;
    c.depth = depth;
  };
  for (let i = 0; i < cells.length; i++) if (state[i] === 0) visit(i);

  // Tops: the biggest first. A library where everything is a top (a LEF, a
  // standard-cell GDS) keeps the order of the file.
  let tops = [];
  cells.forEach((c, i) => { if (!c.used && !c.hidden && c.kind !== 'via') tops.push(i); });
  if (!tops.length) tops = cells.map((_, i) => i).filter((i) => !cells[i].hidden).slice(0, 1);
  const missing = cells.filter((c) => !c.defined && !c.hidden).map((c) => c.name);
  // order: children before the cells that use them.
  return { order, um: bld.um, layers: bld.layers, cells, xf: bld.xf, reps: bld.reps, repBoxes, tops, missing, notes: bld.notes };
}

// Shapes per layer below a cell, with repeats counted (for the layer list).
export function layerCounts(lay, root) {
  // Only what the root uses, from the bottom up: a file can be nested deeper
  // than a function can call itself.
  const inside = new Set([root]), memo = new Map();
  for (let k = lay.order.length - 1; k >= 0; k--) { const ci = lay.order[k], r = lay.cells[ci].refs; if (inside.has(ci)) for (let i = 0; i < r.length; i += 5) if (r[i] >= 0) inside.add(r[i]); }
  for (const ci of lay.order) {
    if (!inside.has(ci)) continue;
    const m = new Map(), c = lay.cells[ci];
    memo.set(ci, m);
    for (const l of c.layers) m.set(l.li, (m.get(l.li) || 0) + l.count);
    const times = new Map();
    for (let i = 0; i < c.refs.length; i += 5) if (c.refs[i] >= 0) times.set(c.refs[i], (times.get(c.refs[i]) || 0) + repCount(lay.reps[c.refs[i + 4]]));
    for (const [k, n] of times) for (const [li, q] of memo.get(k)) m.set(li, (m.get(li) || 0) + q * n);
  }
  return memo.get(root) || new Map();
}

// Direct children of a cell: [[cell, copies], …], most copies first.
export function children(lay, ci) {
  const times = new Map();
  const r = lay.cells[ci].refs;
  for (let i = 0; i < r.length; i += 5) if (r[i] >= 0 && !lay.cells[r[i]].hidden) times.set(r[i], (times.get(r[i]) || 0) + repCount(lay.reps[r[i + 4]]));
  return [...times].sort((a, b) => b[1] - a[1]);
}

// ---- paths ---------------------------------------------------------------

// The outline of a path: half width hw, ends e0/e1 beyond the first and last
// point, or round caps. Corners are mitred like the mask tools do, and cut off
// when they are sharper than a right angle so a hairpin doesn't grow a spike.
export function pathOutline(xy, hw, e0 = 0, e1 = 0, round = false) {
  const p = [];
  for (let i = 0; i < xy.length; i += 2) if (!p.length || xy[i] !== p[p.length - 1][0] || xy[i + 1] !== p[p.length - 1][1]) p.push([xy[i], xy[i + 1]]);
  if (p.length === 1) {
    // A dot: only round or extended ends give it an area.
    const [x, y] = p[0];
    if (round) return circle(x, y, hw);
    return e0 || e1 ? [x - e0, y - hw, x + e1, y - hw, x + e1, y + hw, x - e0, y + hw] : null;
  }
  if (p.length < 2) return null;
  const n = p.length, dir = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = p[i + 1][0] - p[i][0], dy = p[i + 1][1] - p[i][1], l = Math.hypot(dx, dy);
    dir.push([dx / l, dy / l]);
  }
  const left = [], right = [];
  const start = [p[0][0] - dir[0][0] * e0, p[0][1] - dir[0][1] * e0];
  const stop = [p[n - 1][0] + dir[n - 2][0] * e1, p[n - 1][1] + dir[n - 2][1] * e1];
  const side = (q, d) => { left.push(q[0] - d[1] * hw, q[1] + d[0] * hw); right.push(q[0] + d[1] * hw, q[1] - d[0] * hw); };
  side(start, dir[0]);
  for (let i = 1; i < n - 1; i++) {
    const a = dir[i - 1], b = dir[i], cos = a[0] * b[0] + a[1] * b[1], sin = a[0] * b[1] - a[1] * b[0];
    if (Math.abs(sin) < 1e-9 && cos > 0) continue;
    if (cos < -1e-6) { side(p[i], a); side(p[i], b); continue; }
    const k = hw / (1 + cos), mx = -(a[1] + b[1]) * k, my = (a[0] + b[0]) * k;
    left.push(p[i][0] + mx, p[i][1] + my); right.push(p[i][0] - mx, p[i][1] - my);
  }
  side(stop, dir[n - 2]);
  const out = left;
  if (round) cap(out, p[n - 1], dir[n - 2], hw);
  for (let i = right.length - 2; i >= 0; i -= 2) out.push(right[i], right[i + 1]);
  if (round) cap(out, p[0], [-dir[0][0], -dir[0][1]], hw);
  for (let i = 0; i < out.length; i++) out[i] = Math.round(out[i]);
  return out;
}
function cap(out, q, d, r) {
  const a0 = Math.atan2(d[0], -d[1]); // the left side
  for (let i = 1; i < 12; i++) { const a = a0 - Math.PI * i / 12; out.push(q[0] + r * Math.cos(a), q[1] + r * Math.sin(a)); }
}
export function circle(x, y, r, n = 48) {
  const out = [];
  for (let i = 0; i < n; i++) { const a = 2 * Math.PI * i / n; out.push(Math.round(x + r * Math.cos(a)), Math.round(y + r * Math.sin(a))); }
  return out;
}

export function polyArea(xy) {
  let a = 0;
  for (let i = 0, j = xy.length - 2; i < xy.length; j = i, i += 2) a += xy[j] * xy[i + 1] - xy[i] * xy[j + 1];
  return Math.abs(a) / 2;
}
