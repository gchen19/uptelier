// GDSII stream reader. A file is a flat list of records: a length, a type and
// big-endian data; see any copy of the Calma stream manual.
import { LayoutBuilder, pathOutline, nameOf } from './layout-geom.js';

export const isGds = (b) => b.length > 6 && b[2] === 0 && b[3] === 2 && b[0] === 0 && b[1] === 6;

// The 8-byte excess-64 base-16 real.
export function gdsReal(b, p) {
  let m = 0;
  for (let i = 1; i < 8; i++) m = m * 256 + b[p + i];
  const v = m * Math.pow(16, (b[p] & 127) - 64 - 14);
  return b[p] & 128 ? -v : v;
}

// How many bytes of data a record needs before it can be read.
const NEED = { 0x03: 16, 0x0d: 2, 0x0e: 2, 0x16: 2, 0x2e: 2, 0x2a: 2, 0x0f: 4, 0x13: 4, 0x1a: 1, 0x1b: 8, 0x1c: 8, 0x21: 2, 0x30: 4, 0x31: 4 };

export function parseGds(bytes, progress = () => {}) {
  if (!isGds(bytes)) throw new Error('This is not a GDSII file.');
  const lb = new LayoutBuilder();
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (p, n) => { while (n && bytes[p + n - 1] === 0) n--; return nameOf(bytes.subarray(p, p + n)); };
  const end = bytes.length;
  let p = 0, cell = -1, tick = 0, closed = false;
  // The element being read.
  let kind = 0, layer = 0, dt = 0, xy = [], width = 0, ptype = 0, ext0 = 0, ext1 = 0, name = '', mirror = false, mag = 1, angle = 0, cols = 1, rows = 1, str = '';
  while (p + 4 <= end) {
    const len = dv.getUint16(p);
    if (len < 4) { if (len === 0) break; throw new Error('The GDSII file is damaged (bad record length).'); } // zeros pad the last tape block
    if (p + len > end) { lb.note('The file ends in the middle of a record; showing what came before.'); break; }
    const type = bytes[p + 2], q = p + 4, n = len - 4;
    p += len;
    if ((++tick & 0xfffff) === 0) progress(p / end);
    if (n < (NEED[type] || 0)) { lb.note('Some records in this file are too short and were skipped.'); continue; }
    switch (type) {
      case 0x03: { // UNITS: user units per dbu, metres per dbu
        const m = gdsReal(bytes, q + 8) * 1e6;
        if (m > 1e-9 && m < 1e6) lb.um = m;
        break;
      }
      case 0x06: cell = lb.cell(text(q, n)); lb.cells[cell].defined = true; break; // STRNAME
      case 0x07: cell = -1; break; // ENDSTR
      case 0x08: case 0x09: case 0x0a: case 0x0b: case 0x0c: case 0x15: case 0x2d: // BOUNDARY PATH SREF AREF TEXT NODE BOX
        kind = type; layer = 0; dt = 0; xy = []; width = 0; ptype = 0; ext0 = 0; ext1 = 0; name = ''; mirror = false; mag = 1; angle = 0; cols = 1; rows = 1; str = '';
        break;
      case 0x0d: layer = dv.getUint16(q); break;
      case 0x0e: case 0x16: case 0x2e: case 0x2a: dt = dv.getUint16(q); break; // DATATYPE TEXTTYPE BOXTYPE NODETYPE
      case 0x0f: width = dv.getInt32(q); break;
      case 0x10: { // XY; a long polygon may come in several records
        for (let i = 0; i < n >> 2; i++) xy.push(dv.getInt32(q + i * 4));
        break;
      }
      case 0x12: name = text(q, n); break;
      case 0x13: cols = dv.getUint16(q) || 1; rows = dv.getUint16(q + 2) || 1; break;
      case 0x19: str = text(q, n); break;
      case 0x1a: mirror = !!(bytes[q] & 0x80); break;
      case 0x1b: mag = gdsReal(bytes, q) || 1; break;
      case 0x1c: angle = gdsReal(bytes, q); break;
      case 0x21: ptype = dv.getInt16(q); break;
      case 0x30: ext0 = dv.getInt32(q); break;
      case 0x31: ext1 = dv.getInt32(q); break;
      case 0x11: // ENDEL
        if (cell >= 0) element();
        kind = 0;
        break;
      case 0x04: closed = true; p = end; break; // ENDLIB
      default: break; // properties, reference libraries, …: nothing to draw
    }
  }
  if (!closed) lb.note('The file has no end record: it may still be being written.');
  if (!lb.cells.length) throw new Error('This GDSII file has no cells in it.');
  return lb.finish();

  function element() {
    if (xy.length < (kind === 0x0b ? 6 : 2)) return;
    if (xy.length & 1) xy.pop();
    if (kind === 0x08 || kind === 0x2d) lb.poly(cell, lb.layer(layer, dt), xy);
    else if (kind === 0x09) {
      const li = lb.layer(layer, dt);
      if (!width) { lb.wire(cell, li, xy); return; }
      const hw = Math.abs(width) / 2;
      const o = pathOutline(xy, hw, ptype === 2 ? hw : ptype === 4 ? ext0 : 0, ptype === 2 ? hw : ptype === 4 ? ext1 : 0, ptype === 1);
      if (o) lb.poly(cell, li, o);
    } else if (kind === 0x0a) lb.ref(cell, lb.cell(name), xy[0], xy[1], lb.transform(angle, mirror, mag));
    else if (kind === 0x0b) {
      const c = lb.cell(name), xf = lb.transform(angle, mirror, mag);
      const rep = { nx: cols, ny: rows, ax: (xy[2] - xy[0]) / cols, ay: (xy[3] - xy[1]) / cols, bx: (xy[4] - xy[0]) / rows, by: (xy[5] - xy[1]) / rows };
      lb.ref(cell, c, xy[0], xy[1], xf, cols * rows > 1 ? rep : null);
    } else if (kind === 0x0c && str) lb.label(cell, lb.layer(layer, dt), xy[0], xy[1], str);
  }
}
