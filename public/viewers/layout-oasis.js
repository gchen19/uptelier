// OASIS (SEMI P39) reader: the compact successor of GDSII. Almost everything a
// record leaves out is taken from the previous one ("modal variables"), shapes
// repeat by lattice or by list, and whole runs of records can sit in a deflated
// CBLOCK.
import { LayoutBuilder, pathOutline, circle, nameOf } from './layout-geom.js';
import { inflateRaw } from './unpack.js';

const MAGIC = '%SEMI-OASIS\r\n';
export function isOasis(b) {
  for (let i = 0; i < MAGIC.length; i++) if (b[i] !== MAGIC.charCodeAt(i)) return false;
  return true;
}
const damaged = (why) => new Error(`The OASIS file is damaged (${why}).`);

// Up to this many copies of a shape are stored as shapes; more become an array
// of a one-shape cell, which costs the same however many there are.
const INLINE_REP = 32;

class Reader {
  constructor(b) { this.b = b; this.p = 0; this.end = b.length; this.up = []; }
  byte() {
    while (this.p >= this.end) this.pop();
    return this.b[this.p++];
  }
  // CBLOCKs nest the reader; the end of one drops back into the outer stream.
  pop() { if (!this.up.length) throw damaged('it ends too early'); [this.b, this.p, this.end] = this.up.pop(); }
  push(b) { this.up.push([this.b, this.p, this.end]); this.b = b; this.p = 0; this.end = b.length; }
  atEnd() { while (this.p >= this.end && this.up.length) this.pop(); return this.p >= this.end; }
  uint() {
    let v = 0, m = 1, c;
    do {
      c = this.byte();
      v += (c & 127) * m;
      m *= 128;
      if (m > 2 ** 70) throw damaged('a number is too long');
    } while (c & 128);
    return v;
  }
  sint() { const u = this.uint(); const v = Math.floor(u / 2); return u % 2 ? -v : v; }
  real(type = this.uint()) {
    switch (type) {
      case 0: return this.uint();
      case 1: return -this.uint();
      case 2: return 1 / this.uint();
      case 3: return -1 / this.uint();
      case 4: { const a = this.uint(); return a / this.uint(); }
      case 5: { const a = this.uint(); return -a / this.uint(); }
      case 6: case 7: {
        const n = type === 6 ? 4 : 8, d = new DataView(new ArrayBuffer(8));
        for (let i = 0; i < n; i++) d.setUint8(i, this.byte());
        return type === 6 ? d.getFloat32(0, true) : d.getFloat64(0, true);
      }
      default: throw damaged('unknown number type ' + type);
    }
  }
  bytes(n) {
    if (n > this.end - this.p) throw damaged('a string is too long');
    const s = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return s;
  }
  string() {
    const n = this.uint();
    if (n === 0) return '';
    while (this.p >= this.end) this.pop();
    return nameOf(this.bytes(n));
  }
  skipString() { const n = this.uint(); if (n) { while (this.p >= this.end) this.pop(); this.bytes(n); } }
  // Displacements -> [dx, dy]
  delta2() { const u = this.uint(), v = Math.floor(u / 4); return [[v, 0], [0, v], [-v, 0], [0, -v]][u % 4]; }
  oct(d, v) { return [[v, 0], [0, v], [-v, 0], [0, -v], [v, v], [-v, v], [-v, -v], [v, -v]][d]; }
  delta3() { const u = this.uint(); return this.oct(u % 8, Math.floor(u / 8)); }
  gdelta() {
    const u = this.uint();
    if (u % 2 === 0) return this.oct(Math.floor(u / 2) % 8, Math.floor(u / 16));
    const v = Math.floor(u / 4);
    return [Math.floor(u / 2) % 2 ? -v : v, this.sint()];
  }
  // -> offsets from the first point, without it: [dx, dy, …]
  points(poly) {
    const type = this.uint(), n = this.uint();
    if (n > 5e6) throw damaged('a polygon has too many points');
    const out = [];
    let x = 0, y = 0;
    if (type === 0 || type === 1) {
      let horiz = type === 0;
      for (let i = 0; i < n; i++, horiz = !horiz) { const d = this.sint(); if (horiz) x += d; else y += d; out.push(x, y); }
      // The last corner of a rectilinear polygon follows from the others.
      if (poly) { if (type === 0) out.push(0, y); else out.push(x, 0); }
      return out;
    }
    let ddx = 0, ddy = 0;
    for (let i = 0; i < n; i++) {
      let d;
      if (type === 2) d = this.delta2(); else if (type === 3) d = this.delta3(); else if (type === 4) d = this.gdelta();
      else if (type === 5) { d = this.gdelta(); ddx += d[0]; ddy += d[1]; d = [ddx, ddy]; } else throw damaged('unknown point list ' + type);
      x += d[0]; y += d[1];
      out.push(x, y);
    }
    return out;
  }
  // -> null when the previous one is used again
  repetition() {
    const t = this.uint();
    const many = (n) => { if (n > 5e6) throw damaged('a repetition is too long'); return n; };
    const list = (n, step) => { const o = new Int32Array(n * 2); let x = 0, y = 0; for (let i = 1; i < n; i++) { const d = step(); x += d[0]; y += d[1]; o[i * 2] = x; o[i * 2 + 1] = y; } return { offs: o }; };
    switch (t) {
      case 0: return null;
      case 1: { const nx = this.uint() + 2, ny = this.uint() + 2; const ax = this.uint(); return { nx, ny, ax, ay: 0, bx: 0, by: this.uint() }; }
      case 2: { const nx = this.uint() + 2; return { nx, ny: 1, ax: this.uint(), ay: 0, bx: 0, by: 0 }; }
      case 3: { const ny = this.uint() + 2; return { nx: 1, ny, ax: 0, ay: 0, bx: 0, by: this.uint() }; }
      case 4: case 5: { const n = many(this.uint() + 2), g = t === 5 ? this.uint() : 1; return list(n, () => [this.uint() * g, 0]); }
      case 6: case 7: { const n = many(this.uint() + 2), g = t === 7 ? this.uint() : 1; return list(n, () => [0, this.uint() * g]); }
      case 8: { const nx = this.uint() + 2, ny = this.uint() + 2, a = this.gdelta(), b = this.gdelta(); return { nx, ny, ax: a[0], ay: a[1], bx: b[0], by: b[1] }; }
      case 9: { const nx = this.uint() + 2, a = this.gdelta(); return { nx, ny: 1, ax: a[0], ay: a[1], bx: 0, by: 0 }; }
      case 10: case 11: { const n = many(this.uint() + 2), g = t === 11 ? this.uint() : 1; return list(n, () => { const d = this.gdelta(); return [d[0] * g, d[1] * g]; }); }
      default: throw damaged('unknown repetition ' + t);
    }
  }
}

// The 26 trapezoids that need only a type, a width and a height.
export function ctrapezoid(t, w, h) {
  switch (t) {
    case 0: return [0, 0, 0, h, w - h, h, w, 0];
    case 1: return [0, 0, 0, h, w, h, w - h, 0];
    case 2: return [0, 0, h, h, w, h, w, 0];
    case 3: return [h, 0, 0, h, w, h, w, 0];
    case 4: return [0, 0, h, h, w - h, h, w, 0];
    case 5: return [h, 0, 0, h, w, h, w - h, 0];
    case 6: return [0, 0, h, h, w, h, w - h, 0];
    case 7: return [h, 0, 0, h, w - h, h, w, 0];
    case 8: return [0, 0, 0, h, w, h - w, w, 0];
    case 9: return [0, 0, 0, h - w, w, h, w, 0];
    case 10: return [0, 0, 0, h, w, h, w, w];
    case 11: return [0, w, 0, h, w, h, w, 0];
    case 12: return [0, 0, 0, h, w, h - w, w, w];
    case 13: return [0, w, 0, h - w, w, h, w, 0];
    case 14: return [0, 0, 0, h - w, w, h, w, w];
    case 15: return [0, w, 0, h, w, h - w, w, 0];
    case 16: return [0, 0, 0, w, w, 0];
    case 17: return [0, 0, 0, w, w, w];
    case 18: return [0, 0, w, w, w, 0];
    case 19: return [0, w, w, w, w, 0];
    case 20: return [0, 0, h, h, 2 * h, 0];
    case 21: return [0, h, 2 * h, h, h, 0];
    case 22: return [0, 0, 0, 2 * w, w, w];
    case 23: return [0, w, w, 2 * w, w, 0];
    case 24: return [0, 0, 0, h, w, h, w, 0];
    case 25: return [0, 0, 0, w, w, w, w, 0];
    default: throw damaged('unknown trapezoid ' + t);
  }
}

export function parseOasis(bytes, progress = () => {}) {
  if (!isOasis(bytes)) throw new Error('This is not an OASIS file.');
  const r = new Reader(bytes);
  r.p = MAGIC.length;
  const lb = new LayoutBuilder();
  if (r.uint() !== 1) throw damaged('no start record');
  r.skipString();
  const unit = r.real(); // grid steps per micrometre
  if (!(unit > 0)) throw damaged('unit');
  lb.um = 1 / unit;
  if (r.uint() === 0) for (let i = 0; i < 12; i++) r.uint(); // where the name tables are; not needed, everything is read

  // Names may be given by number before the table that defines the number, so a
  // numbered cell is created under its number and renamed at the end.
  const cellByNum = new Map(), cellNames = new Map(), textStrings = new Map(), texts = [];
  const layerNames = [];
  let autoCell = 0, autoText = 0;
  const numbered = (n) => { let c = cellByNum.get(n); if (c === undefined) { c = lb._newCell(''); cellByNum.set(n, c); } return c; };

  let cell = -1, abs = true, stop = false, records = 0, total = 0;
  let px = 0, py = 0, gx = 0, gy = 0, tx = 0, ty = 0;
  let layer, dt, tlayer, ttype, w, h, place = -1, tstr = null, ppts = null, lpts = null, hw, e0, e1, ctype, rad, rep = null;
  const reset = () => {
    abs = true; px = py = gx = gy = tx = ty = 0;
    layer = dt = tlayer = ttype = w = h = hw = e0 = e1 = ctype = rad = undefined;
    place = -1; tstr = ppts = lpts = rep = null;
  };
  const had = (v, what) => { if (v === undefined || v === null) throw damaged(`no ${what}`); return v; };
  const readRep = () => { const n = r.repetition(); if (n) rep = n; return had(rep, 'repetition to use again'); };
  const geom = (info) => { // x, y and repetition of the shape records
    if (info & 0x10) { const d = r.sint(); gx = abs ? d : gx + d; }
    if (info & 0x08) { const d = r.sint(); gy = abs ? d : gy + d; }
    return info & 0x04 ? readRep() : null;
  };
  // Put one shape (points around the origin, or a w x h box) at gx,gy and its copies.
  const put = (rp, li, xy, bw, bh, wire) => {
    if (cell < 0) throw damaged('a shape outside a cell');
    const one = (ci, x, y) => {
      if (!xy) { lb.rect(ci, li, x, y, x + bw, y + bh); return; }
      const o = new Array(xy.length);
      for (let i = 0; i < xy.length; i += 2) { o[i] = xy[i] + x; o[i + 1] = xy[i + 1] + y; }
      if (wire) lb.wire(ci, li, o); else lb.poly(ci, li, o);
    };
    if (!rp) { one(cell, gx, gy); return; }
    const n = rp.offs ? rp.offs.length / 2 : rp.nx * rp.ny;
    if (n > INLINE_REP) { const c = lb.hiddenCell(); one(c, 0, 0); lb.ref(cell, c, gx, gy, lb.matrix(1, 0, 0, 1), rp); return; }
    if (rp.offs) for (let i = 0; i < rp.offs.length; i += 2) one(cell, gx + rp.offs[i], gy + rp.offs[i + 1]);
    else for (let j = 0; j < rp.ny; j++) for (let i = 0; i < rp.nx; i++) one(cell, gx + i * rp.ax + j * rp.bx, gy + i * rp.ay + j * rp.by);
  };
  const layerOf = () => lb.layer(had(layer, 'layer'), had(dt, 'datatype'));
  const interval = () => { const t = r.uint(); if (t === 0) return [0, Infinity]; if (t === 1) return [0, r.uint()]; if (t === 2) return [r.uint(), Infinity]; const a = r.uint(); return t === 3 ? [a, a] : [a, r.uint()]; };
  const value = () => { const t = r.uint(); if (t <= 7) r.real(t); else if (t === 8 || t === 13 || t === 14 || t === 15) r.uint(); else if (t === 9) r.sint(); else if (t <= 12) r.skipString(); else throw damaged('unknown property type'); };

  reset();
  // What was read before the damage is still worth looking at.
  try { read(); } catch (e) {
    if (!/damaged/.test(e.message) || !lb.numbers) throw e;
    lb.note(`${e.message.replace(/\.$/, '')}: showing what came before.`);
  }
  function read() {
    while (!stop) {
      if (r.atEnd()) { lb.note('The file has no end record: it may still be being written.'); break; }
      if ((++records & 0x3ffff) === 0 && !r.up.length) progress(r.p / bytes.length);
      const id = r.uint();
      switch (id) {
        case 0: break; // padding
        case 2: stop = true; break; // END
        case 3: cellNames.set(autoCell++, r.string()); break;
        case 4: { const s = r.string(); cellNames.set(r.uint(), s); break; }
        case 5: textStrings.set(autoText++, r.string()); break;
        case 6: { const s = r.string(); textStrings.set(r.uint(), s); break; }
        case 7: case 9: r.skipString(); break;
        case 8: case 10: r.skipString(); r.uint(); break;
        case 11: { const name = r.string(); layerNames.push({ name, l: interval(), d: interval() }); break; }
        case 12: r.skipString(); interval(); interval(); break;
        case 13: cell = numbered(r.uint()); lb.cells[cell].defined = true; reset(); break;
        case 14: cell = lb.cell(r.string()); lb.cells[cell].defined = true; reset(); break;
        case 15: abs = true; break;
        case 16: abs = false; break;
        case 17: case 18: {
          const info = r.byte();
          if (info & 0x80) place = info & 0x40 ? numbered(r.uint()) : lb.cell(r.string());
          if (place < 0) throw damaged('no cell to place');
          let mag = 1, rot = 0;
          if (id === 17) rot = ((info >> 1) & 3) * 90;
          else { if (info & 4) mag = r.real(); if (info & 2) rot = r.real(); }
          if (info & 0x20) { const d = r.sint(); px = abs ? d : px + d; }
          if (info & 0x10) { const d = r.sint(); py = abs ? d : py + d; }
          const rp = info & 8 ? readRep() : null;
          if (cell < 0) throw damaged('a placement outside a cell');
          lb.ref(cell, place, px, py, lb.transform(rot, !!(info & 1), mag), rp);
          break;
        }
        case 19: {
          const info = r.byte();
          if (info & 0x40) tstr = info & 0x20 ? { num: r.uint() } : { s: r.string() };
          if (info & 1) tlayer = r.uint();
          if (info & 2) ttype = r.uint();
          if (info & 0x10) { const d = r.sint(); tx = abs ? d : tx + d; }
          if (info & 0x08) { const d = r.sint(); ty = abs ? d : ty + d; }
          const rp = info & 4 ? readRep() : null;
          if (cell < 0) throw damaged('a text outside a cell');
          if (texts.length < 500000) texts.push([cell, lb.layer(had(tlayer, 'text layer'), had(ttype, 'text type')), tx, ty, had(tstr, 'text'), rp]);
          break;
        }
        case 20: {
          const info = r.byte();
          if (info & 1) layer = r.uint();
          if (info & 2) dt = r.uint();
          if (info & 0x40) w = r.uint();
          if (info & 0x20) h = r.uint();
          if (info & 0x80) h = w; // a square
          const rp = geom(info);
          put(rp, layerOf(), null, had(w, 'width'), had(h, 'height'));
          break;
        }
        case 21: {
          const info = r.byte();
          if (info & 1) layer = r.uint();
          if (info & 2) dt = r.uint();
          if (info & 0x20) ppts = r.points(true);
          const rp = geom(info);
          put(rp, layerOf(), [0, 0, ...had(ppts, 'polygon')]);
          break;
        }
        case 22: {
          const info = r.byte();
          if (info & 1) layer = r.uint();
          if (info & 2) dt = r.uint();
          if (info & 0x40) hw = r.uint();
          if (info & 0x80) {
            const s = r.uint(), a = (s >> 2) & 3, b = s & 3;
            if (a) e0 = a === 1 ? 0 : a === 2 ? 'hw' : r.sint();
            if (b) e1 = b === 1 ? 0 : b === 2 ? 'hw' : r.sint();
          }
          if (info & 0x20) lpts = r.points(false);
          const rp = geom(info);
          had(hw, 'path width');
          const line = [0, 0, ...had(lpts, 'path')];
          if (!hw) { put(rp, layerOf(), line, 0, 0, true); break; }
          const o = pathOutline(line, hw, e0 === 'hw' ? hw : e0 || 0, e1 === 'hw' ? hw : e1 || 0);
          if (o) put(rp, layerOf(), o);
          break;
        }
        case 23: case 24: case 25: {
          const info = r.byte();
          if (info & 1) layer = r.uint();
          if (info & 2) dt = r.uint();
          if (info & 0x40) w = r.uint();
          if (info & 0x20) h = r.uint();
          const a = id === 25 ? 0 : r.sint(), b = id === 24 ? 0 : r.sint();
          const rp = geom(info);
          had(w, 'width'); had(h, 'height');
          put(rp, layerOf(), info & 0x80
            ? [0, Math.max(a, 0), 0, h + Math.min(b, 0), w, h - Math.max(b, 0), w, -Math.min(a, 0)]
            : [Math.max(a, 0), h, w + Math.min(b, 0), h, w - Math.max(b, 0), 0, -Math.min(a, 0), 0]);
          break;
        }
        case 26: {
          const info = r.byte();
          if (info & 1) layer = r.uint();
          if (info & 2) dt = r.uint();
          if (info & 0x80) ctype = r.uint();
          if (info & 0x40) w = r.uint();
          if (info & 0x20) h = r.uint();
          const rp = geom(info);
          had(ctype, 'trapezoid type');
          put(rp, layerOf(), ctrapezoid(ctype, ctype === 20 || ctype === 21 ? 0 : had(w, 'width'), (ctype >= 16 && ctype <= 19) || ctype === 22 || ctype === 23 || ctype === 25 ? 0 : had(h, 'height')));
          break;
        }
        case 27: {
          const info = r.byte();
          if (info & 1) layer = r.uint();
          if (info & 2) dt = r.uint();
          if (info & 0x20) rad = r.uint();
          const rp = geom(info);
          put(rp, layerOf(), circle(0, 0, had(rad, 'radius')));
          break;
        }
        case 28: {
          const info = r.byte();
          if (info & 4) { if (info & 2) r.uint(); else r.skipString(); }
          if (!(info & 8)) { let n = info >> 4; if (n === 15) n = r.uint(); while (n-- > 0) value(); }
          break;
        }
        case 29: break;
        case 30: r.uint(); r.skipString(); break;
        case 31: r.uint(); r.skipString(); r.uint(); break;
        case 32: r.uint(); r.skipString(); break;
        case 33: {
          const info = r.byte();
          r.uint();
          if (info & 1) layer = r.uint();
          if (info & 2) dt = r.uint();
          r.skipString();
          geom(info);
          break;
        }
        case 34: {
          if (r.uint() !== 0) throw damaged('unknown compression');
          const big = r.uint(), small = r.uint();
          total += big;
          if (total > 2e9) throw new Error('This layout unpacks to more than 2 GB, which is too much for this device.');
          const src = r.bytes(small);
          r.push(inflateRaw(src, big));
          break;
        }
        default: throw damaged('unknown record ' + id);
      }
    }
  }
  // Names, now that every table has been seen.
  const merged = new Map();
  for (const [n, c] of cellByNum) {
    const name = cellNames.get(n);
    // The same cell may be called by number here and by name there.
    const same = name === undefined ? undefined : lb.cellIx.get(name);
    if (same !== undefined && same !== c) {
      // The one with the shapes stays, whichever way it was called.
      const [gone, kept] = lb.cells[same].defined || !lb.cells[c].defined ? [c, same] : [same, c];
      merged.set(gone, kept); lb.cells[gone].hidden = true; lb.cells[gone].defined = true;
    }
    lb.cells[c].name = name === undefined ? `cell ${n}` : name;
  }
  if (merged.size) for (const c of lb.cells) if (c.refs) for (let i = 0; i < c.refs.n; i += 5) { const t = merged.get(c.refs.a[i]); if (t !== undefined) c.refs.a[i] = t; }
  for (const [ci, li, x, y, s, rp] of texts) {
    const t = s.s !== undefined ? s.s : textStrings.get(s.num);
    if (!t) continue;
    if (!rp) lb.label(ci, li, x, y, t);
    else if (rp.offs) for (let i = 0; i < Math.min(rp.offs.length, 20000); i += 2) lb.label(ci, li, x + rp.offs[i], y + rp.offs[i + 1], t);
    else for (let j = 0; j < Math.min(rp.ny, 100); j++) for (let i = 0; i < Math.min(rp.nx, 100); i++) lb.label(ci, li, x + i * rp.ax + j * rp.bx, y + i * rp.ay + j * rp.by, t);
  }
  for (const l of lb.layers) {
    const m = layerNames.find((e) => l.layer >= e.l[0] && l.layer <= e.l[1] && l.datatype >= e.d[0] && l.datatype <= e.d[1]);
    if (m) l.name = m.name;
  }
  if (!lb.cells.length) throw new Error('This OASIS file has no cells in it.');
  return lb.finish();
}
