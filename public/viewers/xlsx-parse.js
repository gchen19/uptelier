// Excel workbooks (.xlsx) -> sheets the table core can read. Pure.
//
//   openBook(buf) -> { sheets: [{ name, hidden, part }], sheet(i) }
//   sheet(i) -> a source for table-core plus { merges, widths, frozen, look(r, c),
//               formula(r, c), hiddenRows, hiddenCols, cut }
//
// Sheet parts can be hundreds of megabytes of XML, so cells are picked out with a
// hand-written scan instead of building a tree.
import { openZip, relsOf } from './ooxml.js';
import { child, kids, find, parseAttrs, unescapeXml } from './xml.js';
import { formatValue, isDateFormat, BUILTIN } from './numfmt.js';
import { parseScheme } from './dml-color.js';
import { colName } from './table-core.js';

const MAX_CELLS = 3e6;
const MAX_SLOTS = 4e7; // with the gaps before them: one cell far right in every row is a lot of nothing
export const colIndex = (ref) => { let n = 0; for (let i = 0; i < ref.length; i++) { const c = ref.charCodeAt(i) & 0xdf; if (c < 65 || c > 90) break; n = n * 26 + c - 64; } return n - 1; };
const rowIndex = (ref) => parseInt(ref.replace(/^\$?[A-Za-z]+\$?/, ''), 10) - 1;
const range = (ref) => { const [a, b = a] = ref.replace(/\$/g, '').split(':'); return [rowIndex(a), colIndex(a), rowIndex(b), colIndex(b)]; };

// Shared strings: <si> items, joined runs, without the phonetic guides.
export function sharedStrings(xml) {
  const out = [];
  if (!xml) return out;
  const re = /<(?:\w+:)?si(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?si>)/g;
  let m;
  while ((m = re.exec(xml))) out.push(m[1] ? runs(m[1]) : '');
  return out;
}
function runs(x) {
  if (x.includes('rPh')) x = x.replace(/<(\w+:)?rPh\b[\s\S]*?<\/(\w+:)?rPh>/g, '');
  let s = '';
  const re = /<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g;
  let m;
  while ((m = re.exec(x))) s += m[1];
  // _x000D_ is how Excel writes characters XML can't hold
  return unescapeXml(s).replace(/_x([0-9A-Fa-f]{4})_/g, (a, h) => { const c = parseInt(h, 16); return c === 13 ? '' : String.fromCharCode(c); }).replace(/\r\n?/g, '\n');
}

const INDEXED = '000000 ffffff ff0000 00ff00 0000ff ffff00 ff00ff 00ffff 000000 ffffff ff0000 00ff00 0000ff ffff00 ff00ff 00ffff 800000 008000 000080 808000 800080 008080 c0c0c0 808080 9999ff 993366 ffffcc ccffff 660066 ff8080 0066cc ccccff 000080 ff00ff ffff00 00ffff 800080 800000 008080 0000ff 00ccff ccffff ccffcc ffff99 99ccff ff99cc cc99ff ffcc99 3366ff 33cccc 99cc00 ffcc00 ff9900 ff6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333'.split(' ');
const THEME = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
function colour(n, scheme) {
  if (!n) return null;
  let hex = null;
  const a = n.attrs;
  if (a.rgb) hex = a.rgb.slice(-6); else if (a.theme !== undefined) hex = scheme[THEME[a.theme]]; else if (a.indexed !== undefined) hex = INDEXED[a.indexed];
  if (!hex || !/^[0-9a-f]{6}$/i.test(hex)) return null;
  const t = Number(a.tint) || 0;
  if (t) hex = [0, 2, 4].map((i) => { const v = parseInt(hex.slice(i, i + 2), 16); return Math.round(t > 0 ? v + (255 - v) * t : v * (1 + t)).toString(16).padStart(2, '0'); }).join('');
  return `#${hex.toLowerCase()}`;
}
function readStyles(xml, scheme) {
  const root = xml && find(xml, 'styleSheet');
  const list = (n, item) => (root && child(root, n) ? kids(child(root, n), item) : []);
  const custom = {};
  for (const f of list('numFmts', 'numFmt')) custom[f.attrs.numFmtId] = f.attrs.formatCode;
  const on = (n, k) => { const e = child(n, k); return !!e && e.attrs.val !== '0' && e.attrs.val !== 'false'; };
  const fonts = list('fonts', 'font').map((f) => ({ b: on(f, 'b'), i: on(f, 'i'), c: colour(child(f, 'color'), scheme) }));
  const fills = list('fills', 'fill').map((f) => { const p = child(f, 'patternFill'); return p && p.attrs.patternType === 'solid' ? colour(child(p, 'fgColor'), scheme) : null; });
  const xfs = list('cellXfs', 'xf').map((x) => {
    const id = x.attrs.numFmtId || '0', f = fonts[x.attrs.fontId] || {}, al = child(x, 'alignment');
    const fmt = custom[id] !== undefined ? custom[id] : BUILTIN[id] || 'General';
    const look = {};
    const bg = fills[x.attrs.fillId];
    if (bg && bg !== '#ffffff') look.bg = bg;
    if (f.b) look.b = 1;
    if (f.i) look.i = 1;
    if (f.c && f.c !== '#000000') look.c = f.c;
    if (al && /^(left|right|center)$/.test(al.attrs.horizontal || '')) look.a = al.attrs.horizontal;
    return { fmt, date: isDateFormat(fmt), look: Object.keys(look).length ? look : null };
  });
  return xfs.length ? xfs : [{ fmt: 'General', date: false, look: null }];
}

export function openBook(buf) {
  const zip = openZip(buf, 'spreadsheet');
  const main = zip.names.find((n) => /^xl\/workbook\d*\.xml$/i.test(n));
  if (!main) throw new Error(zip.names.some((n) => /^xl\/.*\.bin$/i.test(n)) ? 'This is a binary workbook (.xlsb). Save it as .xlsx to see it here.' : 'This file has no Excel workbook in it');
  const wb = find(zip.xml(main), 'workbook');
  const rels = relsOf(zip, main);
  const byType = (t) => { for (const r of rels.values()) if (r.type === t && !r.external) return r.target; return null; };
  const pr = child(wb, 'workbookPr');
  const date1904 = !!pr && /^(1|true)$/.test(pr.attrs.date1904 || '');
  const themePart = byType('theme');
  const scheme = parseScheme(themePart ? find(zip.xml(themePart), 'theme') : null);
  const xfs = readStyles(byType('styles') ? zip.xml(byType('styles')) : null, scheme);
  let strings = null;
  const shared = () => strings || (strings = sharedStrings(byType('sharedStrings') ? zip.text(byType('sharedStrings')) : null));
  const list = child(wb, 'sheets');
  const sheets = (list ? kids(list, 'sheet') : []).map((s) => ({ name: s.attrs.name || 'Sheet', hidden: /hidden/i.test(s.attrs.state || ''), rel: rels.get(s.attrs['r:id'] || Object.entries(s.attrs).find(([k]) => /:id$/.test(k))?.[1]) })).filter((s) => s.rel);
  const active = child(wb, 'bookViews', 'workbookView');
  return {
    sheets: sheets.map(({ name, hidden, rel }) => ({ name, hidden, chart: rel.type === 'chartsheet' })),
    active: Math.min(Number(active && active.attrs.activeTab) || 0, Math.max(0, sheets.length - 1)),
    sheet(i) {
      const { rel } = sheets[i];
      if (rel.type === 'chartsheet') return emptySheet();
      const text = zip.text(rel.target);
      if (text === null) throw new Error('This sheet is missing from the file');
      return readSheet(text, { shared, xfs, date1904 });
    },
  };
}
// A formula written once for a block of cells (t="shared"), moved to one of them:
// references shift unless pinned by $; text and quoted sheet names stay.
export function shiftFormula(f, dr, dc) {
  return f.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'|(?<![\w.$])(\$?)([A-Z]{1,3})(\$?)(\d{1,7})(?![\w(.])/g, (all, pc, c, pr, r) => {
    if (c === undefined) return all;
    const nc = pc ? colIndex(c) : colIndex(c) + dc, nr = pr ? Number(r) : Number(r) + dr;
    return nc < 0 || nr < 1 ? '#REF!' : `${pc}${colName(nc)}${pr}${nr}`;
  });
}
const emptySheet = () => ({ kind: 'xlsx', rows: 0, cols: 0, raw: () => [], text: () => '', merges: [], widths: {}, frozen: [0, 0], look: () => null, formula: () => null, hiddenRows: 0, hiddenCols: [] });

export function readSheet(x, { shared, xfs, date1904 }) {
  const rows = [], styles = [];
  const formulas = new Map();
  const master = new Map();
  let cols = 0, cells = 0, slots = 0, cut = false, noValue = 0;
  const EMPTY = [];
  const sd = /<(\w+:)?sheetData\b[^>]*?(\/)?>/.exec(x);
  const p = (sd && sd[1]) || '';
  const from = sd ? sd.index + sd[0].length : x.length;
  let end = sd && !sd[2] ? x.indexOf(`</${p}sheetData>`, from) : from;
  if (end < 0) end = x.length;
  let hiddenRows = 0;
  const OPEN_C = `<${p}c`, OPEN_R = `<${p}row`, CLOSE_C = `</${p}c>`;
  let i = from, r = -1, c = -1, cur = null, sty = null;
  while (i < end) {
    const lt = x.indexOf('<', i);
    if (lt < 0 || lt >= end) break;
    const after = x.charCodeAt(lt + OPEN_C.length);
    if (x.startsWith(OPEN_C, lt) && (after === 32 || after === 62 || after === 47 || after === 10 || after === 13 || after === 9)) {
      const gt = x.indexOf('>', lt);
      if (gt < 0) break;
      const self = x[gt - 1] === '/';
      const tag = x.slice(lt + OPEN_C.length, self ? gt - 1 : gt);
      let ref = /\br="([A-Za-z]+)/.exec(tag);
      c = ref ? colIndex(ref[1]) : c + 1;
      if (c > 16383 || c < 0) { i = gt + 1; continue; }
      const sm = /\bs="(\d+)"/.exec(tag);
      const s = sm ? Number(sm[1]) : 0;
      if (!cur) { cur = []; sty = []; }
      if (s && s < 65536) { slots += Math.max(0, c + 1 - sty.length); while (sty.length < c) sty.push(0); sty[c] = s; }
      i = gt + 1;
      if (self) continue;
      let close = x.indexOf(CLOSE_C, gt);
      if (close < 0) close = end;
      const inner = x.slice(gt + 1, close);
      i = close + CLOSE_C.length;
      const tm = /\bt="(\w+)"/.exec(tag);
      const t = tm ? tm[1] : 'n';
      const vm = /<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/.exec(inner);
      let v;
      if (t === 'inlineStr') v = runs(inner);
      else if (vm && (vm[1] !== '' || t === 'str')) {
        const q = vm[1];
        if (t === 's') v = shared()[Number(q)] ?? ''; else if (t === 'str') v = unescapeXml(q); else if (t === 'b') v = q.trim() === '1'; else if (t === 'e') v = { e: unescapeXml(q) };
        else if (t === 'd') v = unescapeXml(q); else { v = Number(q); if (Number.isNaN(v)) v = unescapeXml(q); }
      }
      const fi = inner.indexOf('<') >= 0 ? /<(?:\w+:)?f(?:\s([^>]*?))?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?f>)/.exec(inner) : null;
      if (fi) {
        let f = fi[2] ? `=${unescapeXml(fi[2])}` : '=…';
        const si = fi[1] && /\bt="shared"/.test(fi[1]) && /\bsi="(\d+)"/.exec(fi[1]);
        if (si) { if (fi[2]) master.set(si[1], [f, r, c]); else { const m = master.get(si[1]); if (m) f = shiftFormula(m[0], r - m[1], c - m[2]); } }
        if (formulas.size < 200000) formulas.set(r * 16384 + c, f);
        // Written by a program that doesn't calculate: there is no result to show.
        if (v === undefined) { v = f; noValue++; }
      }
      if (v === undefined) continue;
      slots += Math.max(0, c + 1 - cur.length);
      while (cur.length < c) cur.push(null);
      cur[c] = v;
      if (c + 1 > cols) cols = c + 1;
      if (++cells > MAX_CELLS || slots > MAX_SLOTS) { cut = true; break; }
      continue;
    }
    const gt = x.indexOf('>', lt);
    if (gt < 0) break;
    if (x.startsWith(OPEN_R, lt)) {
      const a = x.slice(lt, gt);
      const m = /\br="(\d+)"/.exec(a);
      const nr = m ? Number(m[1]) - 1 : r + 1;
      if (nr >= 0 && nr < 1048576 && nr !== r) {
        while (rows.length < nr) { rows.push(null); styles.push(null); }
        r = nr; cur = rows[r] || []; sty = styles[r] || [];
        rows[r] = cur; styles[r] = sty;
      }
      c = -1;
      if (/\bhidden="(1|true)"/.test(a)) hiddenRows++;
    }
    i = gt + 1;
  }
  while (rows.length && !(rows[rows.length - 1] && rows[rows.length - 1].some((v) => v != null))) rows.pop();

  // What stands around the cells: small, so ordinary searching will do.
  const head = x.slice(0, sd ? sd.index : 0), tail = x.slice(end);
  const merges = [];
  for (const m of tail.matchAll(/<(?:\w+:)?mergeCell\s+ref="([^"]+)"/g)) { const q = range(m[1]); if (q.every((v) => v >= 0) && merges.length < 20000) { merges.push(q); cols = Math.max(cols, Math.min(q[3] + 1, cols + 50)); } }
  const widths = {}, hiddenCols = [];
  for (const m of head.matchAll(/<(?:\w+:)?col\s([^>]*?)\/?>/g)) { const a = parseAttrs(m[1]); const lo = Number(a.min) - 1, hi = Math.min(Number(a.max) - 1, 16383, cols + 5); for (let k = lo; k <= hi; k++) { if (/^(1|true)$/.test(a.hidden || '')) { if (k < cols) hiddenCols.push(k); } else if (Number(a.width) > 0) widths[k] = Number(a.width); } }
  const pane = /<(?:\w+:)?pane\s([^>]*?)\/?>/.exec(head);
  const pa = pane ? parseAttrs(pane[1]) : {};
  const frozen = /^frozen/.test(pa.state || '') ? [Math.round(Number(pa.ySplit) || 0), Math.round(Number(pa.xSplit) || 0)] : [0, 0];
  const af = /<(?:\w+:)?autoFilter\s[^>]*ref="([^"]+)"/.exec(tail);
  const styleOf = (q, k) => xfs[(styles[q] && styles[q][k]) || 0] || xfs[0];
  return {
    kind: 'xlsx', rows: rows.length, cols, date1904, merges, widths, hiddenCols, hiddenRows, frozen, cut, noValue,
    // A filter far down has more above it than fits as a title.
    header: af && range(af[1])[0] < 100 ? range(af[1])[0] : undefined,
    raw: (q) => rows[q] || EMPTY,
    text(q, k, v) {
      if (v == null) return '';
      if (typeof v === 'object') return v.e;
      if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
      const { fmt } = styleOf(q, k);
      if (typeof v === 'string' && !fmt.includes('@')) return v;
      try { return formatValue(v, fmt, date1904); } catch (_) { return String(v); }
    },
    isDate: (q, k) => styleOf(q, k).date,
    look: (q, k) => styleOf(q, k).look,
    fmt: (q, k) => styleOf(q, k).fmt,
    formula: (q, k) => formulas.get(q * 16384 + k) || null,
  };
}
