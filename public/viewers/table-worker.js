// Holds the table for table.js: files with a hundred thousand rows are read,
// sorted and searched here, and the page only asks for the rows on screen.
import { decodeText } from './csv-parse.js';
import { Table, csvSource } from './table-core.js';
import { openBook } from './xlsx-parse.js';

let book = null, src = null, table = null;

function describe() {
  const t = table;
  const merges = src.merges || [];
  return {
    rows: t.count, total: t.total, first: t.first, header: t.header, cols: t.cols, names: t.names, types: t.names.map((_, c) => t.type(c)), lens: t.lens,
    kind: src.kind, delimiter: src.delimiter, merges: merges.slice(0, 5000), widths: src.widths || {}, hiddenCols: src.hiddenCols || [], hiddenRows: src.hiddenRows || 0,
    frozen: src.frozen || [0, 0], cut: !!src.cut, noValue: src.noValue || 0, suggest: t.suggest(),
  };
}
const api = {
  open({ buf, kind }) {
    if (kind === 'xlsx') { book = openBook(buf); return { sheets: book.sheets, active: book.active }; }
    src = csvSource(decodeText(buf), kind);
    return { sheets: null };
  },
  sheet({ i, header }) {
    if (book) src = book.sheet(i);
    table = new Table(src, { header: header == null ? undefined : header });
    return describe();
  },
  header({ header }) { table = new Table(src, { header }); return describe(); },
  view(v) { return { rows: table.setView(v) }; },
  // Rows a..b of the view: texts, plus looks and formula marks where there are any
  rows({ a, b }) {
    const out = [];
    for (let i = a; i < Math.min(b, table.count); i++) out.push(row(table.rowOf(i)));
    return out;
  },
  // Rows above the data that a workbook shows (titles) and the header row itself
  top() { const out = []; if (src.kind === 'xlsx') for (let r = 0; r < Math.min(table.first, 200); r++) out.push(row(r)); return out; },
  above() { const out = []; for (let r = 0; r < Math.min(src.rows, table.header >= 0 ? table.header : table.first, 100); r++) out.push(src.raw(r).join(', ')); return out; },
  cell({ r, c }) { const v = src.raw(r)[c]; const t = v == null ? '' : src.text(r, c, v); return { text: t, raw: typeof v === 'number' && String(v) !== t ? String(v) : null, formula: src.formula ? src.formula(r, c) : null }; },
  find({ q }) { return table.find(q); },
  stats({ c }) { return table.stats(c); },
  series({ x, ys }) { return table.series(x, ys); },
};
function row(r) {
  const raw = src.raw(r), n = Math.min(raw.length, table.cols), t = new Array(n);
  let looks = null;
  for (let c = 0; c < n; c++) { const v = raw[c]; t[c] = v == null ? '' : src.text(r, c, v).slice(0, 300); }
  if (src.look) for (let c = 0; c < table.cols; c++) { const l = src.look(r, c); if (l) (looks || (looks = {}))[c] = l; }
  return { r, t, looks, extra: raw.length > table.cols ? raw.length - table.cols : 0 };
}
self.onmessage = ({ data: { id, op, arg } }) => {
  try { self.postMessage({ id, ok: api[op](arg || {}) }); } catch (e) { self.postMessage({ id, err: String((e && e.message) || e) }); }
};
