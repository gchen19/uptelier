// CSV and TSV text -> rows, without keeping two million little strings: the file
// stays one string plus the offset of each row, and rows are cut up when asked
// for. Pure.
export function decodeText(buf) {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u[0] === 0xff && u[1] === 0xfe) return new TextDecoder('utf-16le').decode(u);
  if (u[0] === 0xfe && u[1] === 0xff) return new TextDecoder('utf-16be').decode(u);
  // Excel writes the local 8-bit encoding when it isn't told otherwise.
  try { return new TextDecoder('utf-8', { fatal: true }).decode(u); } catch (_) { return new TextDecoder('windows-1252').decode(u); }
}

// Fields of one row, from offset a to b (the row's text without its line end).
export function splitRow(text, a, b, d) {
  // Its own string: searching the whole file for a separator this row lacks
  // would make a one-column file quadratic.
  const s = text.slice(a, b);
  const out = [];
  b -= a;
  let i = 0;
  for (;;) {
    let j = i;
    while (j < b && s[j] === ' ' && d !== ' ') j++;
    if (s[j] === '"' && j < b) {
      let k = j + 1, esc = false, end = -1;
      while (k < b) { const q = s.indexOf('"', k); if (q < 0 || q >= b) break; if (s[q + 1] === '"' && q + 1 < b) { esc = true; k = q + 2; continue; } end = q; break; }
      if (end >= 0) {
        let v = s.slice(j + 1, end);
        if (esc) v = v.replace(/""/g, '"');
        let e = s.indexOf(d, end + 1);
        if (e < 0 || e > b) e = b;
        const rest = s.slice(end + 1, e);
        out.push(rest.trim() ? v + rest : v);
        if (e >= b) return out;
        i = e + 1;
        continue;
      }
    }
    let e = s.indexOf(d, i);
    if (e < 0 || e > b) e = b;
    out.push(s.slice(i, e));
    if (e >= b) return out;
    i = e + 1;
  }
}

// Offsets where rows start (one more than there are rows). Line ends inside
// quoted fields don't count; a quote that never closes is just a character.
export function indexRows(s, d, { maxRows = Infinity, from = 0 } = {}) {
  let starts = new Uint32Array(1024), n = 0;
  const add = (v) => { if (n === starts.length) { const t = new Uint32Array(n * 2); t.set(starts); starts = t; } starts[n++] = v; };
  const len = s.length;
  let i = from, noQuotes = false;
  let nextQ = -1, nextD = -1; // remembered, for files where they are rare
  const quote = (k) => { if (nextQ < k) { nextQ = s.indexOf('"', k); if (nextQ < 0) nextQ = Infinity; } return nextQ; };
  const delim = (k) => { if (nextD < k) { nextD = s.indexOf(d, k); if (nextD < 0) nextD = Infinity; } return nextD; };
  while (i < len && n < maxRows) {
    add(i);
    // Without a quote in the line there is nothing to look at but its end.
    let nl = s.indexOf('\n', i);
    if (nl < 0) nl = len;
    if (!noQuotes) {
      let q = quote(i);
      if (q === Infinity) noQuotes = true;
      else if (q < nl) {
        let p = i; // start of the current field
        for (;;) {
          while (p < nl && s[p] === ' ') p++;
          if (s[p] === '"') {
            let k = p + 1, end = -1;
            for (;;) { q = quote(k); if (q === Infinity) break; if (s[q + 1] === '"') { k = q + 2; continue; } end = q; break; }
            if (end < 0) { noQuotes = true; break; }
            if (end > nl) { nl = s.indexOf('\n', end); if (nl < 0) nl = len; }
            p = end + 1;
          }
          const e = delim(p);
          if (e >= nl) break;
          p = e + 1;
        }
      }
    }
    i = nl + 1;
  }
  const done = n < maxRows || i >= len;
  add(Math.min(i, len + 1));
  return { starts: starts.slice(0, n), rows: n - 1, done };
}
export function rowAt(s, idx, r, d) {
  const a = idx.starts[r];
  let b = Math.min(idx.starts[r + 1] - 1, s.length);
  if (b > a && s[b - 1] === '\r') b--;
  return splitRow(s, a, b, d);
}

const COUNT = (rows) => { const m = new Map(); for (const r of rows) m.set(r.length, (m.get(r.length) || 0) + 1); return m; };
// -> { delimiter, from } (from: where the data starts, after an Excel "sep=" line)
export function sniffDelimiter(s, hint) {
  const sep = /^sep=(.)\r?\n/i.exec(s.slice(0, 20));
  if (sep) return { delimiter: sep[1], from: sep[0].length };
  const sample = s.slice(0, 200000);
  let best = { delimiter: hint === 'tsv' ? '\t' : ',', score: 0 };
  for (const d of ['\t', ',', ';', '|']) {
    const idx = indexRows(sample, d, { maxRows: 200 });
    const rows = [];
    for (let r = 0; r < idx.rows; r++) { const f = rowAt(sample, idx, r, d); if (f.length > 1 || f[0].trim()) rows.push(f); }
    if (rows.length > 1 && sample.length < s.length) rows.pop(); // cut in the middle
    let mode = 1, most = 0;
    for (const [k, v] of COUNT(rows)) if (k > 1 && v * Math.log2(k + 1) > most) { most = v * Math.log2(k + 1); mode = k; }
    if (mode < 2) continue;
    const same = rows.filter((r) => r.length === mode).length / rows.length;
    // "1,5;2,5" splits evenly on both: more of the right separator, fewer oddities.
    let score = same * same * Math.log2(mode + 1);
    if ((hint === 'tsv') === (d === '\t')) score *= 1.15;
    if (d === ',' && /^-?\d+,\d+(;-?\d+,\d+)+/m.test(sample)) score *= 0.3;
    if (score > best.score) best = { delimiter: d, score };
  }
  return { delimiter: best.delimiter, from: 0 };
}
