// The table behind the table viewer: what type each column has, sorting,
// filtering, statistics and chart data. Pure; it runs in table-worker.js.
//
// A source is { rows, cols, raw(r) -> values of a row, text(r, c, v), kind }.
// Values are strings (CSV) or numbers, strings, booleans and { e: '#REF!' } (XLSX).
import { sniffDelimiter, indexRows, rowAt } from './csv-parse.js';

const DAY = 864e5;
const NUM = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
// "1,234.5", "12 %", "$5", "-3" with a real minus sign -> number, or NaN
export function toNumber(s, comma = false) {
  if (typeof s === 'number') return s;
  if (typeof s !== 'string') return NaN;
  let t = s.trim();
  if (!t || t.length > 40) return NaN;
  if (NUM.test(t)) return comma && /^[+-]?\d{1,3}(\.\d{3})+$/.test(t) ? Number(t.replace(/\./g, '')) : Number(t);
  if (/^(nan|null|n\/?a|inf(inity)?|-inf(inity)?|-)$/i.test(t)) return NaN;
  t = t.replace(/\u2212/g, '-');
  let k = 1;
  if (/%$/.test(t)) { k = 0.01; t = t.slice(0, -1).trim(); }
  t = t.replace(/^([+-]?)[$€£]\s*/, '$1');
  if (comma) t = /^[+-]?\d{1,3}(?:[. ]\d{3})*,\d*$|^[+-]?\d*,\d+(?:[eE][+-]?\d+)?$/.test(t) ? t.replace(/[. ]/g, '').replace(',', '.') : t; else if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d*)?$/.test(t)) t = t.replace(/,/g, '');
  if (/^0x[0-9a-f]+$/i.test(t)) return Number(t);
  return NUM.test(t) ? Number(t) * k : NaN;
}
// ISO dates and times, y/m/d, and d/m/y or m/d/y when told which. -> ms, or NaN
const ISO = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/;
const SLASH = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m)?)?$/i;
export function toDate(s, dayFirst = false) {
  if (typeof s !== 'string') return NaN;
  const t = s.trim();
  let m = ISO.exec(t);
  if (m) {
    const [y, mo, d] = [m[1], m[2], m[3]].map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return NaN;
    let v = Date.UTC(y, mo - 1, d, +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) + (m[7] ? Number(`0.${m[7]}`) * 1000 : 0);
    if (m[8] && m[8] !== 'Z') { const o = /([+-])(\d{2}):?(\d{2})/.exec(m[8]); v -= (o[1] === '-' ? -1 : 1) * (o[2] * 60 + +o[3]) * 60000; }
    return v;
  }
  m = SLASH.exec(t);
  if (!m) return NaN;
  const [d, mo] = dayFirst ? [+m[1], +m[2]] : [+m[2], +m[1]];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return NaN;
  let h = +(m[4] || 0);
  if (m[7]) h = (h % 12) + (/p/i.test(m[7]) ? 12 : 0);
  return Date.UTC(+m[3], mo - 1, d, h, +(m[5] || 0), +(m[6] || 0));
}

export function csvSource(text, hint) {
  const { delimiter, from } = sniffDelimiter(text, hint);
  const idx = indexRows(text, delimiter, { from });
  let rows = idx.rows;
  while (rows && !rowAt(text, idx, rows - 1, delimiter).some((x) => x.trim())) rows--; // empty last lines
  let last = -1, lastRow = null;
  const raw = (r) => (r === last ? lastRow : ((last = r), (lastRow = rowAt(text, idx, r, delimiter))));
  return { kind: 'csv', rows, delimiter, raw, text: (r, c, v) => (v == null ? '' : v) };
}

const blank = (v) => v == null || v === '' || (typeof v === 'string' && !v.trim());

export class Table {
  // header: index of the header row, -1 for none, undefined to find out
  constructor(src, { header } = {}) {
    this.src = src;
    this.commas = new Set();
    // Width: the usual number of fields, so that one odd line doesn't add columns.
    const n = Math.min(src.rows, 2000), counts = new Map();
    let widest = 0;
    for (let r = 0; r < n; r++) { const l = src.raw(r).length; counts.set(l, (counts.get(l) || 0) + 1); widest = Math.max(widest, l); }
    let mode = 1, most = 0;
    for (const [k, v] of counts) if (v > most || (v === most && k > mode)) { most = v; mode = k; }
    this.mode = mode;
    this.cols = src.cols || Math.min(widest, 5000);
    this.header = header !== undefined ? header : this._findHeader();
    this.first = this.header >= 0 ? this.header + 1 : src.kind === 'csv' ? this._preamble() : 0;
    this._types();
    this.filters = []; this.sort = null; this.order = null;
  }
  _isData(v) { return typeof v === 'number' || (typeof v === 'string' && (!Number.isNaN(toNumber(v)) || !Number.isNaN(toNumber(v, true)) || !Number.isNaN(toDate(v)) || !Number.isNaN(toDate(v, true)))); }
  // Instruments put settings above the data; they are shorter rows.
  _preamble() { const { src } = this; if (this.mode < 2) return 0; for (let r = 0; r < Math.min(src.rows, 200); r++) if (src.raw(r).length === this.mode && src.raw(r).filter((v) => !blank(v)).length > this.mode / 2) return r; return 0; }
  _findHeader() {
    const { src } = this;
    if (src.header !== undefined && src.header !== null) return src.header;
    if (!src.rows) return -1;
    const top = src.kind === 'csv' ? this._preamble() : 0;
    const limit = Math.min(src.rows, src.kind === 'csv' ? top + 1 : 30);
    for (let h = top; h < limit; h++) {
      const row = src.raw(h);
      const filled = row.filter((v) => !blank(v));
      if (!filled.length) continue;
      if (src.kind !== 'csv' && (filled.length < 2 || filled.length < this.mode * 0.6)) continue;
      if (filled.some((v) => this._isData(v) || typeof v === 'object')) return -1;
      // Names over data: some column turns into numbers below, or all are different.
      let data = 0, below = 0;
      for (let r = h + 1; r < Math.min(src.rows, h + 30); r++) { below++; const q = src.raw(r); if (row.some((v, c) => !blank(v) && !blank(q[c]) && this._isData(q[c]))) data++; }
      if (!below) return src.kind === 'csv' && filled.length > 1 ? h : -1;
      if (data >= below * 0.5) return h;
      const uniq = new Set(filled.map((v) => String(v).trim().toLowerCase())).size === filled.length;
      const short = filled.every((v) => String(v).length < 60) && !filled.some((v) => /^\s*(https?:|\/)/.test(v));
      return uniq && short && filled.length === row.length && filled.length > 1 ? h : -1;
    }
    return -1;
  }
  _types() {
    const { src, cols, first } = this;
    const step = Math.max(1, Math.floor((src.rows - first) / 1500));
    const stat = Array.from({ length: cols }, () => ({ n: 0, num: 0, comma: 0, dot: 0, date: 0, date2: 0, len: 0 }));
    const look = (r) => {
      const row = src.raw(r);
      for (let c = 0; c < Math.min(cols, row.length); c++) {
        const v = row[c];
        if (blank(v)) continue;
        // A formula nobody calculated yet says nothing about its column.
        if (typeof v === 'string' && v[0] === '=' && src.formula && src.formula(r, c) === v) continue;
        const s = stat[c], t = src.text(r, c, v);
        s.n++; s.len = Math.max(s.len, Math.min(80, t.length));
        if (typeof v === 'number') { if (src.isDate && src.isDate(r, c)) s.date++; else s.num++; continue; }
        if (typeof v !== 'string') continue;
        const a = toNumber(v), b = toNumber(v, true);
        if (!Number.isNaN(a) || /^\s*(nan|n\/?a|null|-|inf)\s*$/i.test(v)) s.num++;
        if (!Number.isNaN(b)) s.comma++;
        if (/\.\d+\s*%?$/.test(v) && !/,/.test(v)) s.dot++;
        if (!Number.isNaN(toDate(v))) s.date++;
        if (!Number.isNaN(toDate(v, true))) s.date2++;
      }
    };
    for (let r = first; r < Math.min(src.rows, first + 300); r++) look(r);
    for (let r = first + 300; r < src.rows; r += step) look(r);
    this.types = stat.map((s, c) => {
      if (!s.n) return 'text';
      if (s.comma > s.num && !s.dot && s.comma >= s.n * 0.9) { this.commas.add(c); return 'number'; }
      if (s.num >= s.n * 0.9) return 'number';
      if (s.date >= s.n * 0.9 && s.date >= s.date2) return 'date';
      if (s.date2 >= s.n * 0.9) return 'dateD'; // day first
      return 'text';
    });
    this.lens = stat.map((s) => s.len);
    const h = this.header >= 0 ? src.raw(this.header) : [];
    this.names = Array.from({ length: cols }, (_, c) => (blank(h[c]) ? '' : src.text(this.header, c, h[c]).trim().replace(/\s+/g, ' ').slice(0, 200)));
  }
  type(c) { return this.types[c] === 'dateD' ? 'date' : this.types[c]; }
  // A value as a number for sorting and charts: ms for dates.
  num(r, c, v) {
    if (this.type(c) === 'date') return typeof v === 'number' ? (v - (this.src.date1904 ? 24107 : 25569)) * DAY : toDate(v, this.types[c] === 'dateD');
    return typeof v === 'number' ? v : typeof v === 'boolean' ? Number(v) : toNumber(v, this.commas.has(c));
  }
  get total() { return this.src.rows - this.first; }
  get count() { return this.order ? this.order.length : this.total; }
  rowOf(i) { return this.order ? this.order[i] : this.first + i; }
  column(c) { // numbers of the current view
    const n = this.count, out = new Float64Array(n);
    for (let i = 0; i < n; i++) { const r = this.rowOf(i); const v = this.src.raw(r)[c]; out[i] = blank(v) ? NaN : this.num(r, c, v); }
    return out;
  }
  // sort: { col, dir: 1 | -1 } | null; filters: [{ col (-1: any), text }]
  setView({ sort = null, filters = [] }) {
    const { src, first } = this;
    this.sort = sort; this.filters = filters.filter((f) => f.text && f.text.trim());
    if (!sort && !this.filters.length) { this.order = null; return this.count; }
    const tests = this.filters.map((f) => this._test(f));
    let keep = new Uint32Array(this.total), n = 0;
    for (let r = first; r < src.rows; r++) { const row = src.raw(r); if (tests.every((t) => t(r, row))) keep[n++] = r; }
    keep = keep.slice(0, n);
    if (sort) {
      const { col, dir } = sort;
      const slot = new Uint32Array(n);
      for (let i = 0; i < n; i++) slot[i] = i;
      if (this.type(col) !== 'text') {
        const k = new Float64Array(n);
        for (let i = 0; i < n; i++) { const v = src.raw(keep[i])[col]; k[i] = blank(v) ? NaN : this.num(keep[i], col, v); }
        slot.sort((a, b) => { const x = k[a], y = k[b]; if (x !== x) return y !== y ? a - b : 1; if (y !== y) return -1; return x === y ? a - b : x < y ? -dir : dir; });
      } else {
        const col2 = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
        const k = new Array(n);
        for (let i = 0; i < n; i++) { const v = src.raw(keep[i])[col]; k[i] = blank(v) ? null : src.text(keep[i], col, v); }
        slot.sort((a, b) => { const x = k[a], y = k[b]; if (x === null) return y === null ? a - b : 1; if (y === null) return -1; return (x === y ? 0 : col2.compare(x, y)) * dir || a - b; });
      }
      this.order = slot.map((i) => keep[i]);
    } else this.order = keep;
    return this.count;
  }
  // "abc" contains, "!abc" doesn't, "=x" is, ">5", "<=3.3", "1..5" (numbers or
  // dates), "empty", "!empty"
  _test({ col, text }) {
    const t = text.trim();
    const cells = (r, row) => (col >= 0 ? [[col, row[col]]] : row.map((v, c) => [c, v]));
    const any = (f) => (r, row) => { for (const [c, v] of cells(r, row)) if (f(r, c, v)) return true; return false; };
    const val = (x, c) => (this.type(c) === 'date' ? toDate(x.length === 4 ? `${x}-01-01` : x.length === 7 ? `${x}-01` : x, this.types[c] === 'dateD') : toNumber(x, this.commas.has(c)));
    if (/^=?empty$/i.test(t)) return any((r, c, v) => blank(v));
    if (/^!\s*empty$/i.test(t)) return any((r, c, v) => !blank(v));
    let m = /^(>=|<=|>|<|≥|≤)\s*(\S.*)$/.exec(t);
    if (m) {
      const op = m[1].replace('≥', '>=').replace('≤', '<=');
      return any((r, c, v) => { if (blank(v)) return false; const a = this.num(r, c, v), b = val(m[2], c); return op === '>' ? a > b : op === '<' ? a < b : op === '>=' ? a >= b : a <= b; });
    }
    m = /^(\S+)\s*\.\.\s*(\S+)$/.exec(t);
    const plain = (x) => !Number.isNaN(toNumber(x)) || !Number.isNaN(toNumber(x, true)) || /^\d{4}(-\d\d?){0,2}([T ].*)?$/.test(x) || !Number.isNaN(toDate(x));
    if (m && plain(m[1]) && plain(m[2])) return any((r, c, v) => { if (blank(v)) return false; const a = this.num(r, c, v); return a >= val(m[1], c) && a <= val(m[2], c); });
    if (t[0] === '=') { const q = t.slice(1).trim().toLowerCase(); return any((r, c, v) => { const s = blank(v) ? '' : this.src.text(r, c, v).trim().toLowerCase(); return s === q || (typeof v === 'number' && v === toNumber(q)); }); }
    const not = t[0] === '!' && t.length > 1, q = (not ? t.slice(1) : t).toLowerCase();
    const has = any((r, c, v) => !blank(v) && this.src.text(r, c, v).toLowerCase().includes(q));
    return not ? (r, row) => !has(r, row) : has;
  }
  // Cells of the current view that contain q: [row in view, column] pairs, flat
  find(q, max = 5000) {
    const out = [], n = this.count;
    q = q.toLowerCase();
    for (let i = 0; i < n && out.length < max * 2; i++) { const r = this.rowOf(i), row = this.src.raw(r); for (let c = 0; c < Math.min(row.length, this.cols); c++) if (!blank(row[c]) && this.src.text(r, c, row[c]).toLowerCase().includes(q)) out.push(i, c); }
    return out;
  }
  stats(c) {
    const { src } = this, n = this.count, type = this.type(c);
    let empty = 0;
    const seen = new Map();
    for (let i = 0; i < n; i++) {
      const r = this.rowOf(i), v = src.raw(r)[c];
      if (blank(v)) { empty++; continue; }
      const t = src.text(r, c, v);
      if (seen.has(t)) seen.set(t, seen.get(t) + 1); else if (seen.size < 50000) seen.set(t, 1);
    }
    const out = { type, rows: n, empty, filled: n - empty, distinct: seen.size, more: seen.size >= 50000 };
    if (type === 'text') { out.top = [...seen].sort((a, b) => b[1] - a[1]).slice(0, 8); return out; }
    const k = this.column(c).filter((x) => Number.isFinite(x)).sort();
    if (!k.length) return out;
    // Welford: means of large numbers with small differences stay right.
    let mean = 0, m2 = 0, sum = 0, j = 0;
    for (const x of k) { j++; const d = x - mean; mean += d / j; m2 += d * (x - mean); sum += x; }
    const at = (p) => { const x = (k.length - 1) * p, lo = Math.floor(x); return k[lo] + (k[Math.min(lo + 1, k.length - 1)] - k[lo]) * (x - lo); };
    Object.assign(out, { n: k.length, min: k[0], max: k[k.length - 1], mean, sum, sd: k.length > 1 ? Math.sqrt(m2 / (k.length - 1)) : 0, median: at(0.5), p5: at(0.05), p95: at(0.95) });
    if (out.max > out.min) {
      const bins = Math.max(6, Math.min(24, Math.ceil(Math.sqrt(k.length))));
      const step = type === 'date' ? (out.max - out.min) / bins : niceStep((out.max - out.min) / bins);
      const lo = type === 'date' ? out.min : Math.floor(out.min / step) * step;
      const h = new Array(Math.floor((out.max - lo) / step + 1e-9) + 1).fill(0);
      for (const x of k) h[Math.min(h.length - 1, Math.floor((x - lo) / step + 1e-9))]++;
      // The largest value sitting exactly on the last edge belongs to the bar before.
      if (h.length > 1 && lo + (h.length - 1) * step >= out.max - step * 1e-9) h[h.length - 2] += h.pop();
      out.hist = { lo, step, counts: h };
    }
    return out;
  }
  // Data for the quick chart. x: column or -1 for the row number. Long series are
  // reduced to the lowest and highest point of each slice, so spikes stay visible.
  series(x, ys, slices = 800) {
    const n = this.count;
    const xs = x >= 0 && this.type(x) !== 'text' ? this.column(x) : Float64Array.from({ length: n }, (_, i) => i + 1);
    let up = true, down = true, prev = NaN, bad = 0;
    for (const v of xs) { if (v !== v) { bad++; continue; } if (v < prev) up = false; if (v > prev) down = false; prev = v; }
    const labels = x >= 0 && this.type(x) === 'text' && n <= 60 ? Array.from({ length: n }, (_, i) => { const r = this.rowOf(i), v = this.src.raw(r)[x]; return blank(v) ? '' : this.src.text(r, x, v).slice(0, 80); }) : null;
    const ordered = (up || down) && !bad;
    const out = ys.map((c) => {
      const v = this.column(c);
      const px = [], py = [], pr = [];
      const add = (i) => { px.push(xs[i]); py.push(v[i]); pr.push(i); };
      if (n <= slices * 4 || !ordered) {
        const step = ordered ? 1 : Math.max(1, Math.ceil(n / 6000));
        for (let i = 0; i < n; i += step) add(i);
      } else {
        const w = n / slices;
        for (let s = 0; s < slices; s++) {
          const a = Math.floor(s * w), b = Math.min(n, Math.floor((s + 1) * w));
          let lo = -1, hi = -1;
          for (let i = a; i < b; i++) { if (v[i] !== v[i]) continue; if (lo < 0 || v[i] < v[lo]) lo = i; if (hi < 0 || v[i] > v[hi]) hi = i; }
          if (lo < 0) { add(a); continue; }
          for (const i of [...new Set([a, lo, hi, b - 1])].sort((p, q) => p - q)) add(i);
        }
      }
      return { col: c, x: px, y: py, row: pr };
    });
    return { kind: labels ? 'bar' : ordered ? 'line' : 'scatter', xType: x >= 0 && !labels ? this.type(x) : labels ? 'text' : 'row', labels, series: out, reduced: n > slices * 4 };
  }
  // A first guess for the chart: time or sweep columns make good x axes.
  suggest() {
    const nums = [];
    for (let c = 0; c < this.cols && nums.length < 40; c++) if (this.type(c) === 'number') nums.push(c);
    let x = -1;
    const head = Math.min(this.cols, 4), id = (c) => /^(id|index|no\.?|#|nr\.?|row|count)$/i.test(this.names[c]);
    const rising = (c) => { let prev = -Infinity; for (let i = 0; i < Math.min(this.total, 3000); i++) { const v = this.num(this.first + i, c, this.src.raw(this.first + i)[c]); if (!(v > prev)) return false; prev = v; } return true; };
    for (let c = 0; c < head && x < 0; c++) if (this.type(c) === 'date' && this.total > 2) x = c;
    for (let c = 0; c < head && x < 0; c++) if (this.type(c) === 'number' && this.total > 2 && !id(c) && rising(c)) x = c;
    if (x < 0 && this.total <= 60 && this.type(0) === 'text' && this.cols > 1) x = 0;
    // An index column says nothing as a curve.
    const y = nums.filter((c) => c !== x && !id(c)).slice(0, 2);
    return { x, y: y.length ? y : nums.filter((c) => c !== x).slice(0, 1) };
  }
}
export function niceStep(raw) { const p = 10 ** Math.floor(Math.log10(raw)); const f = raw / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p; }
export function colName(c) { let s = ''; for (c += 1; c > 0; c = Math.floor((c - 1) / 26)) s = String.fromCharCode(65 + ((c - 1) % 26)) + s; return s; }
