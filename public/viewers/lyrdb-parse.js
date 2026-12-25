// KLayout's report database (.lyrdb): what a rule check (DRC) found, by rule,
// with the places as shapes. Pure data: no DOM, runs in the layout worker and in
// tests. A report can hold a million errors, so its items are read one by one
// from the text rather than as a tree, and kept in flat arrays.
//
//   parseLyrdb(text) -> {
//     description, original, generator, top,   strings, '' when not said
//     cats:  [{ name, path, description, n, waived }]   n counts every error
//     cells: [{ name, layoutName, refs: [{ parent, m }] }]   m: [a b c d e f], µm
//     total, kept,                             errors in the file, and in here
//     cat, cell, rings: Int32Array             per item: its rule, its cell, and
//                                              where its rings stop
//     kinds: Uint8Array, ends: Int32Array      per ring: RING.*, where it stops
//     pts: Float64Array                        x, y in µm in the item's cell
//     words: { [item]: [text] }, waived: { [item]: true }
//   }
import { parseXml, unescapeXml } from './xml.js';
import { pathOutline } from './layout-geom.js';

export const RING = { polygon: 0, hole: 1, edge: 2, pair: 3, point: 4 };
export const KEEP = { perRule: 20000, all: 200000, points: 4e6 };

const kid = (e, name) => (e && e.kids.find((k) => k.name === name)) || null;
const kids = (e, name) => (e ? e.kids.filter((k) => k.name === name) : []);
const textOf = (e, name) => { const k = kid(e, name); return k ? k.text.trim() : ''; };

// 'metal.1'.'width\'s' -> the names from the outside in. Quotes only where a
// name needs them.
export function splitPath(s) {
  const out = [];
  const re = /\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|([^.]+))\s*(?:\.|$)/y;
  let m;
  while (re.lastIndex < s.length && (m = re.exec(s))) out.push(m[3] !== undefined ? m[3].trim() : unquote(m[1] !== undefined ? m[1] : m[2]));
  return out.length ? out : [s];
}
const unquote = (s) => s.replace(/\\(.)/g, (m, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));

// "m45 *2 12,1": mirrored at a line of 45°, twice the size, moved. A mirror at
// an angle is one at the x axis and a turn by twice that angle.
export function parseTrans(s) {
  const m = /^\s*([rm])(-?[\d.eE+-]+)\s+(?:\*(\S+)\s+)?(-?[\d.eE+-]+)\s*,\s*(-?[\d.eE+-]+)/.exec(s);
  if (!m) return null;
  const flip = m[1] === 'm' ? -1 : 1, deg = Number(m[2]) * (flip < 0 ? 2 : 1), mag = m[3] === undefined ? 1 : Number(m[3]);
  const e = Number(m[4]), f = Number(m[5]);
  if (![deg, mag, e, f].every(Number.isFinite)) return null;
  const q = ((deg % 360) + 360) % 360, t = q * Math.PI / 180;
  const c = q % 90 ? Math.cos(t) : [1, 0, -1, 0][q / 90], n = q % 90 ? Math.sin(t) : [0, 1, 0, -1][q / 90];
  return [c * mag, n * mag, -n * mag * flip, c * mag * flip, e, f].map((v) => v || 0);
}

const NUM = /-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g;
function points(s) {
  const out = (s.match(NUM) || []).map(Number);
  if (out.length % 2) out.pop();
  return out;
}

// One <value> -> { rings: [[kind, xy]], text }
export function parseValue(raw) {
  let s = raw.trim();
  // A tag says what the value is: [depth], [#'my tag'].
  const tag = /^\[#?(?:'((?:[^'\\]|\\.)*)'|([^\]]*))\]\s*/.exec(s);
  if (tag) s = s.slice(tag[0].length);
  const name = tag ? (tag[1] !== undefined ? unquote(tag[1]) : tag[2]) + ': ' : '';
  const m = /^([a-z-]+):\s*/.exec(s);
  const kind = m ? m[1] : '', v = m ? s.slice(m[0].length) : s;
  const one = (k, xy) => (xy.length ? [[k, xy]] : []);
  switch (kind) {
    case 'polygon': return { rings: v.replace(/^\(|\)$/g, '').split('/').flatMap((r, i) => { const p = points(r); return p.length >= 6 ? [[i ? RING.hole : RING.polygon, p]] : []; }), text: '' };
    case 'box': { const [a, b, c, d] = points(v); return { rings: d === undefined ? [] : one(RING.polygon, [a, b, c, b, c, d, a, d]), text: '' }; }
    case 'edge': { const p = points(v); return { rings: p.length === 4 ? one(RING.edge, p) : [], text: '' }; }
    case 'edge-pair': { const p = points(v); return { rings: p.length === 8 ? one(RING.pair, p) : [], text: '' }; }
    case 'path': {
      const at = v.indexOf(')'), p = points(v.slice(0, at)), o = (k) => Number((new RegExp(`\\b${k}=(\\S+)`).exec(v.slice(at)) || [])[1]) || 0;
      if (p.length < 4) return { rings: [], text: '' };
      const w = o('w');
      if (!(w > 0)) return { rings: segments(p), text: '' };
      // Half circles at the ends when they are as long as that takes, else
      // straight. (pathOutline rounds to whole units, as a layout has them.)
      const U = 1e5, near = (q) => Math.abs(q - w / 2) < 1e-6, round = /\br=true/.test(v) && near(o('bx')) && near(o('ex'));
      const out = pathOutline(p.map((q) => q * U), w / 2 * U, round ? 0 : o('bx') * U, round ? 0 : o('ex') * U, round);
      return { rings: out ? one(RING.polygon, out.map((q) => q / U)) : [], text: '' };
    }
    case 'label': {
      const q = /^\(\s*(?:'((?:[^'\\]|\\.)*)'|([^,]*)),\s*(.*)\)$/.exec(v), p = q ? points(q[3].replace(/^[rm]\S+\s+(?:\*\S+\s+)?/, '')) : [];
      return { rings: p.length >= 2 ? one(RING.point, p.slice(0, 2)) : [], text: name + (q ? (q[1] !== undefined ? unquote(q[1]) : q[2]) : v) };
    }
    case 'text': case 'float': { const q = /^'((?:[^'\\]|\\.)*)'$/.exec(v); return { rings: [], text: name + (q ? unquote(q[1]) : v) }; }
    default: return { rings: [], text: s ? name + s : '' };
  }
}
const segments = (p) => { const out = []; for (let i = 0; i + 3 < p.length; i += 2) out.push([RING.edge, p.slice(i, i + 4)]); return out; };

export function parseLyrdb(text, keep = KEEP) {
  if (!/<report-database[\s>]/.test(text.slice(0, 4000))) throw new Error('This is not a KLayout report database.');
  const from = text.indexOf('<items>');
  const head = parseXml(from < 0 ? text : text.slice(0, from)).kids.find((k) => k.name === 'report-database');
  const cats = [], catIx = new Map(), cells = [], cellIx = new Map();
  const addCat = (path, description) => {
    const key = JSON.stringify(path);
    let i = catIx.get(key);
    if (i === undefined) { i = cats.length; catIx.set(key, i); cats.push({ name: path.join(' › '), path, description, n: 0, waived: 0 }); }
    return i;
  };
  const walk = (list, path) => { for (const c of kids(list, 'category')) { const p = [...path, textOf(c, 'name')]; addCat(p, textOf(c, 'description')); walk(kid(c, 'categories'), p); } };
  walk(kid(head, 'categories'), []);
  const addCell = (name, layoutName = '', refs = []) => {
    let i = cellIx.get(name);
    if (i === undefined) { i = cells.length; cellIx.set(name, i); cells.push({ name, layoutName: layoutName || name.replace(/:[^:]*$/, ''), refs }); }
    return i;
  };
  for (const c of kids(kid(head, 'cells'), 'cell')) {
    const variant = textOf(c, 'variant'), name = textOf(c, 'name');
    const refs = kids(kid(c, 'references'), 'ref').slice(0, 4).map((r) => ({ parent: textOf(r, 'parent'), m: parseTrans(textOf(r, 'trans')) })).filter((r) => r.m);
    addCell(variant ? `${name}:${variant}` : name, textOf(c, 'layout-name') || name, refs);
  }

  const cat = [], cell = [], rings = [], kinds = [], ends = [], words = {}, waived = {};
  let pts = new Float64Array(1024), np = 0, total = 0, kept = 0;
  const rawCat = new Map(); // the same few hundred names a million times
  const inner = (s, name) => { const a = s.indexOf(`<${name}>`); if (a < 0) return ''; const b = s.indexOf(`</${name}>`, a); return b < 0 ? '' : s.slice(a + name.length + 2, b); };
  for (let i = from; i >= 0;) {
    const a = text.indexOf('<item>', i);
    if (a < 0) break;
    const b = text.indexOf('</item>', a);
    if (b < 0) break; // cut off while it was written
    i = b + 7;
    const s = text.slice(a, b), values = s.indexOf('<values>'), about = values < 0 ? s : s.slice(0, values);
    const n = Math.max(1, parseInt(inner(about, 'multiplicity'), 10) || 1);
    const rc = inner(about, 'category');
    let ci = rawCat.get(rc);
    if (ci === undefined) { ci = addCat(splitPath(unescapeXml(rc).trim()), ''); rawCat.set(rc, ci); }
    const isWaived = /(?:^|,)\s*'?waived'?\s*(?:,|$)/.test(unescapeXml(inner(about, 'tags')));
    total += n; cats[ci].n += n;
    if (isWaived) cats[ci].waived += n;
    cats[ci].kept = cats[ci].kept || 0;
    if (cats[ci].kept >= keep.perRule || kept >= keep.all || np >= keep.points) continue;
    cats[ci].kept++;
    const said = [];
    if (values >= 0) for (const m of s.slice(values).matchAll(/<value>([^<]*)<\/value>/g)) {
      const v = parseValue(unescapeXml(m[1]));
      if (v.text && said.length < 20) said.push(v.text.slice(0, 400));
      for (const [k, xy] of v.rings) {
        if (!xy.every(Number.isFinite)) continue;
        if (np + xy.length > pts.length) { const g = new Float64Array(Math.max(pts.length * 2, np + xy.length)); g.set(pts); pts = g; }
        pts.set(xy, np); np += xy.length;
        kinds.push(k); ends.push(np >> 1);
      }
    }
    const comment = unescapeXml(inner(about, 'comment')).trim();
    if (comment) said.push(comment.slice(0, 400));
    if (said.length) words[kept] = said;
    if (isWaived) waived[kept] = true;
    cat.push(ci); cell.push(addCell(unescapeXml(inner(about, 'cell')).trim())); rings.push(kinds.length);
    kept++;
  }
  return {
    description: textOf(head, 'description'), original: textOf(head, 'original-file'), generator: textOf(head, 'generator'), top: textOf(head, 'top-cell'),
    cats, cells, total, kept,
    cat: Int32Array.from(cat), cell: Int32Array.from(cell), rings: Int32Array.from(rings), kinds: Uint8Array.from(kinds), ends: Int32Array.from(ends), pts: pts.slice(0, np), words, waived,
  };
}

// a after b, both [a b c d e f].
export const compose = (p, q) => [p[0] * q[0] + p[2] * q[1], p[1] * q[0] + p[3] * q[1], p[0] * q[2] + p[2] * q[3], p[1] * q[2] + p[3] * q[3], p[0] * q[4] + p[2] * q[5] + p[4], p[1] * q[4] + p[3] * q[5] + p[5]];

// Where a report's cells are when `root` is shown: a matrix, or null for one
// that is not in it. The report names one place of each cell, which is enough.
export function placeCells(rep, root) {
  const ix = new Map(rep.cells.map((c, i) => [c.name, i])), memo = new Map();
  const at = (i, seen) => {
    if (memo.has(i)) return memo.get(i);
    const c = rep.cells[i];
    let m = c.layoutName === root || c.name === root ? [1, 0, 0, 1, 0, 0] : null;
    if (!m && !seen.has(i) && seen.size < 200) {
      seen.add(i);
      for (const r of c.refs) { const p = ix.has(r.parent) ? at(ix.get(r.parent), seen) : r.parent === root ? [1, 0, 0, 1, 0, 0] : null; if (p) { m = compose(p, r.m); break; } }
      seen.delete(i);
    }
    memo.set(i, m);
    return m;
  };
  return rep.cells.map((c, i) => at(i, new Set()));
}

// The distance between the two edges of a pair: for a width or a spacing rule,
// what was measured.
export function pairGap([a, b, c, d, e, f, g, h]) {
  const seg = (px, py, x0, y0, x1, y1) => { const dx = x1 - x0, dy = y1 - y0, l = dx * dx + dy * dy, t = l ? Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / l)) : 0; return Math.hypot(px - x0 - t * dx, py - y0 - t * dy); };
  const side = (px, py, x0, y0, x1, y1) => Math.sign((x1 - x0) * (py - y0) - (y1 - y0) * (px - x0));
  if (side(a, b, e, f, g, h) * side(c, d, e, f, g, h) < 0 && side(e, f, a, b, c, d) * side(g, h, a, b, c, d) < 0) return 0;
  return Math.min(seg(a, b, e, f, g, h), seg(c, d, e, f, g, h), seg(e, f, a, b, c, d), seg(g, h, a, b, c, d));
}
