const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const FIX = path.join(__dirname, '..', 'e2e', 'fixtures', 'viewers');
const read = (f) => fs.readFileSync(path.join(FIX, f));
const parse = () => import('../public/viewers/plot-parse.js');
const math = () => import('../public/viewers/plot-math.js');
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} is not ${b}`);

test('touchstone: a dB two-port in GHz, 21 before 12, named ports', async () => {
  const { parseTouchstone, decibels, phase } = await parse();
  const t = parseTouchstone(read('filter.s2p').toString(), { ports: 2 });
  assert.strictEqual(t.n, 161);
  assert.deepStrictEqual(t.names, ['S11', 'S12', 'S21', 'S22']);
  assert.deepStrictEqual(t.portNames, ['RF_IN', 'RF_OUT']);
  assert.deepStrictEqual(t.z0, [50, 50]);
  near(t.freq[0], 1.5e9);
  // First line of the file: 1.5 S11(dB,deg) S21(dB,deg) …
  const row = read('filter.s2p').toString().split('\n').find((l) => /^1\.5 /.test(l)).split(' ').map(Number);
  near(decibels(t.re[0], t.im[0])[0], row[1], 1e-6);
  near(phase(t.re[0], t.im[0])[0], row[2], 1e-5);
  near(decibels(t.re[2], t.im[2])[0], row[3], 1e-6);
});

test('touchstone: 2-port data is column order, larger ports row order over several lines', async () => {
  const { parseTouchstone } = await parse();
  const two = parseTouchstone('# HZ S RI R 50\n1 11 0 21 0 12 0 22 0\n', { ports: 2 });
  assert.deepStrictEqual(two.re.map((a) => a[0]), [11, 12, 21, 22]);
  const four = parseTouchstone(read('coupler.s4p').toString(), { ports: 4 });
  assert.strictEqual(four.n, 21);
  near(Math.hypot(four.re[2][0], four.im[2][0]), 0.7, 1e-6); // S13
  near(four.re[3][0], 0.02, 1e-6); // S14
});

test('touchstone: defaults, tabs, comments, CRLF, a cut-off last line', async () => {
  const { parseTouchstone } = await parse();
  const t = parseTouchstone('! no option line\r\n1\t0.5\t90 ! note\r\n2 0.4 45\r\n3 0.3', { ports: 1 });
  assert.strictEqual(t.n, 2);
  near(t.freq[1], 2e9);
  near(t.im[0][0], 0.5);
  assert.match(t.notes.join(), /last point is incomplete/);
});

test('touchstone: version 2 with 12_21 order, references and a noise section', async () => {
  const { parseTouchstone } = await parse();
  const t = parseTouchstone(read('amp-v2.s2p').toString(), { ports: 2 });
  assert.strictEqual(t.version, 2);
  assert.strictEqual(t.n, 3);
  assert.deepStrictEqual(t.z0, [50, 75]);
  near(Math.hypot(t.re[1][0], t.im[1][0]), 0.05); // S12 comes first
  near(Math.hypot(t.re[2][0], t.im[2][0]), 4);
  assert.strictEqual(t.noise.length, 2);
});

test('touchstone: version 1 noise table, normalised Z, triangular matrices', async () => {
  const { parseTouchstone } = await parse();
  const n = parseTouchstone('# GHz S MA R 50\n1 .1 0 2 0 .1 0 .1 0\n2 .1 0 2 0 .1 0 .1 0\n1 0.5 0.4 60 0.1\n2 0.6 0.4 60 0.1\n', { ports: 2 });
  assert.strictEqual(n.n, 2);
  assert.strictEqual(n.noise.length, 2);
  const z = parseTouchstone('# GHz Z RI R 50\n1 2 1\n', { ports: 1 });
  assert.deepStrictEqual([z.re[0][0], z.im[0][0], z.names[0]], [100, 50, 'Z11']);
  const l = parseTouchstone('[Version] 2.0\n# GHz S RI R 50\n[Number of Ports] 3\n[Matrix Format] Lower\n[Network Data]\n1 1 0\n2 0 3 0\n4 0 5 0 6 0\n[End]', { ports: 3 });
  assert.deepStrictEqual(l.re.map((a) => a[0]), [1, 2, 4, 2, 3, 5, 4, 5, 6]);
});

test('touchstone: junk is refused in words, never a hang', async () => {
  const { parseTouchstone } = await parse();
  assert.throws(() => parseTouchstone('hello world\n', { ports: 2 }), /Line 1 is not Touchstone/);
  assert.throws(() => parseTouchstone('# GHz S MA R 50\n', { ports: 2 }), /no frequency points/);
  assert.throws(() => parseTouchstone('1 2 3', { ports: 4 }), /does not fit a 4-port/);
});

test('raw: ngspice binary with three analyses in one file', async () => {
  const { parseRaw } = await parse();
  const p = parseRaw(new Uint8Array(read('rc-ngspice.raw')));
  assert.deepStrictEqual(p.map((q) => [q.title, q.complex, q.vars.length]), [['Operating Point', false, 3], ['AC Analysis', true, 4], ['Transient Analysis', false, 4]]);
  assert.strictEqual(p[0].n, 1);
  const ac = p[1], out = ac.vars.findIndex((v) => v.name === 'v(out)');
  near(ac.xs()[0], 10); near(ac.xs()[ac.n - 1], 1e6, 1e-6);
  near(Math.hypot(ac.column(out).re[0], ac.column(out).im[0]), 1, 1e-3);
  const tr = p[2];
  near(tr.xs()[tr.n - 1], 400e-6, 1e-6);
});

test('raw: ngspice ASCII reads the same network', async () => {
  const { parseRaw, decibels } = await parse();
  const [a] = parseRaw(new Uint8Array(read('rc-ngspice-ascii.raw')));
  const p = parseRaw(new Uint8Array(read('rc-ngspice.raw')))[1];
  const ca = a.column(1), cb = p.column(2);
  near(decibels(ca.re, ca.im)[a.n - 1], decibels(cb.re, cb.im)[p.n - 1], 1e-6);
});

test('raw: LTspice with a UTF-16 header, float data, .step runs and their names', async () => {
  const { parseRaw, parseStepLog } = await parse();
  const [p] = parseRaw(new Uint8Array(read('step-ltspice.raw')));
  assert.deepStrictEqual([p.n, p.steps, p.runs.length], [183, true, 3]);
  const xs = p.xs();
  assert.ok(xs.every((x) => x >= 0), 'compressed points lose their sign');
  const v = p.column(1).re;
  assert.ok(v instanceof Float32Array);
  p.runs.forEach(([, e], i) => near(v[e - 1], 5 * (1 - Math.exp(-1e-3 / ([1e3, 2.2e3, 4.7e3][i] * 47e-9))), 1e-5));
  assert.deepStrictEqual(parseStepLog(new Uint8Array(read('step-ltspice.log'))), ['r=1000', 'r=2200', 'r=4700']);
  const [a] = parseRaw(new Uint8Array(read('ac-ltspice-ascii.raw')));
  assert.deepStrictEqual([a.n, a.complex], [26, true]);
  near(a.column(1).re[0], 1 / (1 + (2 * Math.PI * 10 * 47e-6) ** 2), 1e-9);
});

function rawFile({ flags = 'real', points, vars, rows, title = 'T' }) {
  const head = `Title: ${title}\nPlotname: Transient Analysis\nFlags: ${flags}\nNo. Variables: ${vars.length}\nNo. Points: ${points}\nVariables:\n${vars.map((v, i) => `\t${i}\t${v[0]}\t${v[1]}\n`).join('')}Binary:\n`;
  return Buffer.concat([Buffer.from(head), Buffer.from(new Float64Array(rows.flat()).buffer)]);
}
const TV = [['time', 'time'], ['v(a)', 'voltage']];

test('raw: a running simulation (count still 0, half a row) shows what is there', async () => {
  const { parseRaw } = await parse();
  const f = rawFile({ points: 0, vars: TV, rows: [[0, 1], [1, 2], [2, 3]] });
  assert.strictEqual(parseRaw(new Uint8Array(f.subarray(0, f.length - 5)))[0].n, 2);
  const g = rawFile({ points: 9, vars: TV, rows: [[0, 1], [1, 2]] });
  assert.match(parseRaw(new Uint8Array(g))[0].notes.join(), /2 of 9 points/);
  assert.throws(() => parseRaw(new Uint8Array(rawFile({ points: 0, vars: TV, rows: [] }))), /still be running/);
});

test('raw: ngspice loops that repeat an analysis become its runs', async () => {
  const { parseRaw } = await parse();
  const one = (k, name) => rawFile({ points: 3, vars: [...TV, [name, 'notype']], rows: [[0, k, k], [1, 2 * k, k], [2, 3 * k, k]] });
  const [p, ...rest] = parseRaw(new Uint8Array(Buffer.concat([one(1, '1k'), one(2, '10k')])));
  assert.strictEqual(rest.length, 0);
  assert.deepStrictEqual([p.n, p.steps, p.runs, p.runNames], [6, true, [[0, 3], [3, 6]], ['1k', '10k']]);
  assert.deepStrictEqual([...p.column(0).re], [1, 2, 3, 2, 4, 6]);
});

test('raw: other .raw files and damaged headers are refused', async () => {
  const { looksLikeRaw, parseRaw } = await parse();
  assert.ok(!looksLikeRaw(new Uint8Array([0xff, 0xd8, 1, 2, 3])));
  assert.ok(looksLikeRaw(new Uint8Array(read('step-ltspice.raw'))));
  assert.throws(() => parseRaw(new TextEncoder().encode('Title: x\nNo. Variables: 99999999\nVariables:\n')), /makes no sense/);
  assert.throws(() => parseRaw(new TextEncoder().encode('Title: x\nNo. Variables: 2\nVari')), /ends inside its header/);
});

test('runs: steps, a sweep that turns round, and a wandering x', async () => {
  const { findRuns } = await parse();
  assert.deepStrictEqual(findRuns([0, 1, 2, 3, 0, 1, 2, 3]), { runs: [[0, 4], [4, 8]], steps: true, sorted: true });
  assert.deepStrictEqual(findRuns([0, 1, 2, 1, 0]), { runs: [[0, 3], [2, 5]], steps: false, sorted: true });
  assert.strictEqual(findRuns(Array.from({ length: 100 }, (_, i) => Math.sin(i * 7) * 50)).sorted, false);
  assert.deepStrictEqual(findRuns([1, 1, 10, 1, 10], { stepped: true }).runs, [[0, 1], [1, 3], [3, 5]]);
  assert.deepStrictEqual(findRuns([]).runs, [[0, 0]]);
});

test('group delay of a pure delay is that delay; unwrapped phase is continuous', async () => {
  const { groupDelay, phase } = await parse();
  const f = Float64Array.from({ length: 101 }, (_, i) => 1e9 + i * 1e7), re = f.map((x) => Math.cos(-2 * Math.PI * x * 3e-9)), im = f.map((x) => Math.sin(-2 * Math.PI * x * 3e-9));
  for (const d of groupDelay(f, re, im, [[0, 101]])) near(d, 3e-9, 1e-15);
  const p = phase(re, im, [[0, 101]]);
  near(p[100] - p[0], -360 * 3e-9 * 1e9, 1e-6);
});

test('numbers: engineering notation out and in', async () => {
  const { fmt, parseSI } = await math();
  assert.strictEqual(fmt(2.45e9, 'Hz'), '2.45 GHz');
  assert.strictEqual(fmt(-0.00099999999, 'A'), '−1 mA');
  assert.strictEqual(fmt(-0.004, 'dB'), '0 dB');
  assert.strictEqual(fmt(NaN, 'V'), '–');
  assert.strictEqual(parseSI('2.4G', 'Hz'), 2.4e9);
  assert.strictEqual(parseSI('2.4 ghz', 'Hz'), 2.4e9);
  assert.strictEqual(parseSI('10us', 's'), 10 * 1e-6);
  assert.strictEqual(parseSI('3meg'), 3e6);
  assert.ok(Number.isNaN(parseSI('2.4 parsecs', 'Hz')));
});

test('axes: ticks stay round, inside the range and few', async () => {
  const { linTicks, linLabels, logTicks, wantsLog } = await math();
  assert.deepStrictEqual(linTicks(1.5e9, 3.5e9, 5).ticks, [1.5e9, 2e9, 2.5e9, 3e9, 3.5e9]);
  assert.deepStrictEqual(linLabels(linTicks(0, 1e-3, 5), 's'), { labels: ['0.0', '0.2', '0.4', '0.6', '0.8', '1.0'], prefix: 'm' });
  assert.strictEqual(linTicks(-180, 180, 4, '°').step, 90);
  assert.deepStrictEqual(logTicks(10, 1e6, 330).major, [10, 100, 1e3, 1e4, 1e5, 1e6]);
  assert.deepStrictEqual(linTicks(NaN, 1, 5).ticks, []);
  assert.ok(wantsLog(Float64Array.from({ length: 50 }, (_, i) => 10 ** (i / 10))));
  assert.ok(!wantsLog(Float64Array.from({ length: 50 }, (_, i) => 1 + i)));
});

test('columns: min/max of a stretch and values between points', async () => {
  const { MinMax, valueAt } = await math();
  const y = Float64Array.from({ length: 5000 }, (_, i) => (i === 3777 ? 99 : Math.sin(i)));
  y[10] = NaN;
  const m = new MinMax(y);
  for (const [s, e] of [[0, 5000], [100, 3777], [3000, 4900], [3777, 3778]]) {
    const cut = [...y.slice(s, e)].filter((v) => !Number.isNaN(v));
    assert.deepStrictEqual(m.range(s, e), [Math.min(...cut), Math.max(...cut)]);
  }
  const xs = [0, 1, 3], ys = [0, 10, 30];
  near(valueAt(xs, ys, [0, 3], 2).y, 20);
  assert.strictEqual(valueAt(xs, ys, [0, 3], 2.2, true).x, 3);
  assert.strictEqual(valueAt(xs, ys, [0, 3], 4), null);
  near(valueAt([3, 1, 0], [30, 10, 0], [0, 3], 2).y, 20); // a sweep downwards
});
