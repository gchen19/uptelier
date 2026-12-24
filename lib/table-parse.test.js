const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const fx = (n) => fs.readFileSync(path.join(__dirname, '../e2e/fixtures/viewers', n));
const csv = () => import('../public/viewers/csv-parse.js');
const core = () => import('../public/viewers/table-core.js');
const rowsOf = async (text, hint) => { const { sniffDelimiter, indexRows, rowAt } = await csv(); const { delimiter: d, from } = sniffDelimiter(text, hint); const i = indexRows(text, d, { from }); return Array.from({ length: i.rows }, (_, r) => rowAt(text, i, r, d)); };

test('CSV: quotes, line ends and separators', async () => {
  assert.deepStrictEqual(await rowsOf('a,b\r\n"x\r\ny","q ""z"""\r\n,\r\n'), [['a', 'b'], ['x\r\ny', 'q "z"'], ['', '']]);
  assert.deepStrictEqual(await rowsOf('a;b\n1,5;2,5\n3,5;4,5\n'), [['a', 'b'], ['1,5', '2,5'], ['3,5', '4,5']]);
  assert.deepStrictEqual(await rowsOf('sep=;\na;b\n'), [['a', 'b']]);
  assert.deepStrictEqual(await rowsOf('a\tb\n1\t2', 'tsv'), [['a', 'b'], ['1', '2']]);
  assert.deepStrictEqual(await rowsOf('n,size\nbolt,3" long\nnut,"open\n'), [['n', 'size'], ['bolt', '3" long'], ['nut', '"open']]); // stray quotes are characters
  assert.deepStrictEqual(await rowsOf(''), []);
});

test('CSV: encodings', async () => {
  const { decodeText } = await csv();
  assert.strictEqual(decodeText(Buffer.from([0xef, 0xbb, 0xbf, 0x61])), 'a');
  assert.strictEqual(decodeText(Buffer.from([0xff, 0xfe, 0x61, 0, 0xb5, 0])), 'aµ');
  assert.strictEqual(decodeText(Buffer.from([0x32, 0x35, 0xb0, 0x43])), '25°C'); // windows-1252
});

test('CSV: files that could make a scan quadratic stay fast', async () => {
  const { csvSource, Table } = await core();
  for (const text of ['x\n' + '123\n'.repeat(200000), 'a,b\n' + '"x\n'.repeat(200000), 'a,b\n' + 'x"y,1\n'.repeat(100000), ','.repeat(200000)]) {
    const t0 = Date.now();
    const t = new Table(csvSource(text, 'csv'));
    t.setView({ sort: { col: 0, dir: -1 } });
    assert.ok(Date.now() - t0 < 5000, `${text.slice(0, 8)} took ${Date.now() - t0} ms`);
  }
});

test('numbers and dates', async () => {
  const { toNumber, toDate, colName } = await core();
  for (const [s, v] of [['1,234.5', 1234.5], ['12 %', 0.12], ['$5', 5], ['\u22123', -3], ['1e-9', 1e-9], ['0x1F', 31], ['.5', 0.5]]) assert.strictEqual(toNumber(s), v, s);
  for (const s of ['R12', '1.2.3', '', 'nan', '1,2', '3V3']) assert.ok(Number.isNaN(toNumber(s)), s);
  assert.strictEqual(toNumber('1.234,5', true), 1234.5);
  assert.strictEqual(toDate('2026-01-02T03:04:05.5Z'), Date.UTC(2026, 0, 2, 3, 4, 5, 500));
  assert.strictEqual(toDate('2026-01-02T00:00+02:00'), Date.UTC(2026, 0, 1, 22));
  assert.strictEqual(toDate('31.12.2026', true), Date.UTC(2026, 11, 31));
  assert.ok(Number.isNaN(toDate('2026-13-01')));
  assert.deepStrictEqual([0, 25, 26, 701, 702].map(colName), ['A', 'Z', 'AA', 'ZZ', 'AAA']);
});

test('an oscilloscope export: settings above, header found, chart suggested', async () => {
  const { csvSource, Table } = await core();
  const t = new Table(csvSource(fx('scope.csv').toString(), 'csv'));
  assert.deepStrictEqual([t.header, t.total, t.names, t.types], [3, 200, ['Time (s)', 'CH1 (V)', 'CH2 (A)'], ['number', 'number', 'number']]);
  assert.deepStrictEqual(t.suggest(), { x: 0, y: [1, 2] });
  assert.strictEqual(t.series(0, [1]).kind, 'line');
  assert.strictEqual(new Table(csvSource('1,2\n3,4\n', 'csv')).header, -1);
});

test('sorting, filters and statistics', async () => {
  const { csvSource, Table } = await core();
  const t = new Table(csvSource('ref,val,when\nR10,5,2026-01-03\nR2,,2026-02-01\nC1,1,2026-01-20\nR1,3,2025-12-31\n', 'csv'));
  const refs = () => Array.from({ length: t.count }, (_, i) => t.src.raw(t.rowOf(i))[0]);
  const view = (sort, ...filters) => { t.setView({ sort, filters: filters.map(([col, text]) => ({ col, text })) }); return refs(); };
  assert.deepStrictEqual(view({ col: 0, dir: 1 }), ['C1', 'R1', 'R2', 'R10']); // natural order
  assert.deepStrictEqual(view({ col: 1, dir: 1 }), ['C1', 'R1', 'R10', 'R2']); // empty last,
  assert.deepStrictEqual(view({ col: 1, dir: -1 }), ['R10', 'R1', 'C1', 'R2']); // both ways
  assert.deepStrictEqual(view({ col: 2, dir: -1 }), ['R2', 'C1', 'R10', 'R1']);
  assert.deepStrictEqual(view(null, [0, 'r']), ['R10', 'R2', 'R1']);
  assert.deepStrictEqual(view(null, [0, '=r1']), ['R1']);
  assert.deepStrictEqual(view(null, [0, '!r']), ['C1']);
  assert.deepStrictEqual(view(null, [1, '>1']), ['R10', 'R1']);
  assert.deepStrictEqual(view(null, [1, '1..3']), ['C1', 'R1']);
  assert.deepStrictEqual(view(null, [1, 'empty']), ['R2']);
  assert.deepStrictEqual(view(null, [2, '>=2026-01'], [1, '!empty']), ['R10', 'C1']);
  view(null);
  const s = t.stats(1);
  assert.deepStrictEqual([s.n, s.empty, s.min, s.max, s.mean, s.median, s.sd], [3, 1, 1, 5, 3, 3, 2]);
  assert.strictEqual(s.hist.counts.reduce((a, b) => a + b), 3);
  assert.deepStrictEqual(t.find('r1'), [0, 0, 3, 0]);
});

test('chart data keeps spikes when it is reduced', async () => {
  const { csvSource, Table } = await core();
  const t = new Table(csvSource('t,v\n' + Array.from({ length: 50000 }, (_, i) => `${i},${i === 31234 ? 99 : 1}`).join('\n'), 'csv'));
  const s = t.series(0, [1]).series[0];
  assert.ok(s.x.length < 4000 && s.y.includes(99));
});

test('XLSX written by openpyxl', async () => {
  const { openBook } = await import('../public/viewers/xlsx-parse.js');
  const { Table } = await core();
  const b = openBook(fx('rails.xlsx'));
  assert.deepStrictEqual(b.sheets.map((s) => [s.name, s.hidden]), [['Rails', false], ['Sweep', false], ['Notes', true]]);
  const s = b.sheet(0), t = new Table(s), text = (r) => s.raw(r).map((v, c) => s.text(r, c, v));
  assert.strictEqual(t.header, 2);
  assert.deepStrictEqual(text(3), ['3V3', '3.30', '3.310', '0.3%', '5 Jan 2026', 'ok']);
  assert.strictEqual(text(7)[2], '1,234,567.89');
  assert.strictEqual(s.formula(7, 1), '=SUM(B4:B7)');
  assert.deepStrictEqual(s.merges, [[0, 0, 0, 5]]);
  assert.deepStrictEqual(s.look(2, 0), { bg: '#1f4e79', b: 1, c: '#ffffff' });
  assert.deepStrictEqual(t.types, ['text', 'number', 'number', 'number', 'date', 'text']);
  assert.strictEqual(b.sheet(1).rows, 61);
  assert.throws(() => openBook(Buffer.from('not a zip')), Error);
});

test('number formats', async () => {
  const { formatValue, isDateFormat } = await import('../public/viewers/numfmt.js');
  for (const [v, f, want] of [[0.1234, '0.0%', '12.3%'], [-1234.5, '#,##0.00;(#,##0.00)', '(1,234.50)'], [1234567, '0.00E+00', '1.23E+06'], [46027.5, 'yyyy-mm-dd h:mm', '2026-01-05 12:00'], [1.5, '[h]:mm', '36:00'], [3.3, '0.0" V"', '3.3 V'], [0.1 + 0.2, 'General', '0.3'], [5, '0;-0;"none"', '5'], [0, '0;-0;"none"', 'none']]) assert.strictEqual(formatValue(v, f), want, f);
  assert.ok(isDateFormat('d-mmm-yy') && !isDateFormat('0.0" days"') && !isDateFormat('[Red]0.0'));
});

test('number formats: halves, small numbers, roll-over, dates beyond the calendar', async () => {
  const { fixed, general, formatValue } = await import('../public/viewers/numfmt.js');
  assert.deepStrictEqual([fixed(1.005, 2), fixed(113.02499999999999, 2), fixed(2.675, 2), fixed(0.5, 0), fixed(1e-9, 3)], ['1.01', '113.03', '2.68', '1', '0.000']);
  assert.deepStrictEqual([general(1e-5), general(1.23456789e-7), general(1e-10), general(0.1 + 0.2)], ['0.00001', '1.23457E-07', '1E-10', '0.3']);
  assert.strictEqual(formatValue(0.999999, '##0.0E+0'), '1.0E+0');
  assert.strictEqual(formatValue(0.999999, '[h]:mm'), '24:00');
  assert.ok(!/NaN/.test(formatValue(1e9, 'yyyy-mm-dd')));
});

test('xlsx: shared formulas are moved to their own cell', async () => {
  const { shiftFormula } = await import('../public/viewers/xlsx-parse.js');
  assert.strictEqual(shiftFormula('=LOG10(A1)+\'My A1\'!B2&"A1"+Sheet2!$C3+A$1', 1, 1), '=LOG10(B2)+\'My A1\'!C3&"A1"+Sheet2!$C4+B$1');
  const { openBook } = await import('../public/viewers/xlsx-parse.js');
  const sheet = openBook(fx('shared-formulas.xlsx')).sheet(0); // written by exceljs
  assert.strictEqual(sheet.formula(4, 2), '=SUM($A5:B$2)&"A2"');
});
