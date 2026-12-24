const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const V = '../public/viewers/';
const fx = (n) => new Uint8Array(fs.readFileSync(path.join(__dirname, '../e2e/fixtures/viewers', n)));
const enc = (s) => new TextEncoder().encode(s);

async function dump(w) {
  const { format } = await import(V + 'wave-data.js');
  const out = {};
  for (const v of w.vars) {
    let p = v.name + v.range;
    for (let s = v.scope; s >= 0; s = w.scopes[s].parent) p = `${w.scopes[s].name}.${p}`;
    const sig = w.signals([v.id])[0], list = [];
    for (let i = 0; i < sig.n; i++) {
      const f = format(sig, i, 'bin');
      if (!list.length || list[list.length - 1][1] !== f) list.push([w.times[sig.t[i]], f]);
    }
    out[p] = list;
  }
  return out;
}

const HEAD = '$timescale 10 ps $end\n$scope module top $end\n$var wire 1 ! clk $end\n$var wire 12 " d [11:0] $end\n$var real 64 # v $end\n$var string 1 $ s $end\n$upscope $end\n$enddefinitions $end\n';

test('VCD: values, x and z, short vectors, reals and strings', async () => {
  const { parseVcd } = await import(V + 'wave-vcd.js');
  const w = parseVcd(enc(HEAD + '#0\n$dumpvars\nx!\nbx "\nr1.5 #\nsIDLE $\n$end\n#5\n1!\nb101 "\n#7\n0!\nbz1 "\nr-2e3 #\nsRUN $\n#7\nz!\n#9\n'));
  assert.strictEqual(w.sec, 1e-11);
  assert.deepStrictEqual([w.start, w.end], [0, 9]);
  const d = await dump(w);
  assert.deepStrictEqual(d['top.clk'], [[0, 'x'], [5, '1'], [7, 'z']], 'the last change at one time counts');
  assert.deepStrictEqual(d['top.d[11:0]'], [[0, 'x'.repeat(12)], [5, '000000000101'], [7, 'z'.repeat(11) + '1']]);
  assert.deepStrictEqual(d['top.v'], [[0, '1.5'], [7, '-2000']]);
  assert.deepStrictEqual(d['top.s'], [[0, 'IDLE'], [7, 'RUN']]);
});

test('FST in every packing holds the same waves as the VCD it was made from', async () => {
  const { parseVcd } = await import(V + 'wave-vcd.js');
  const { parseFst, isFst } = await import(V + 'wave-fst.js');
  const want = await dump(parseVcd(fx('uart.vcd')));
  assert.ok(Object.keys(want).length > 12);
  for (const f of ['uart-lz4.fst', 'uart-fastlz.fst', 'uart-zlib.fst', 'uart-gz.fst']) {
    const b = fx(f);
    assert.ok(isFst(b), f);
    const w = parseFst(b), got = await dump(w);
    assert.strictEqual(w.sec, 1e-12);
    assert.deepStrictEqual(Object.keys(got).sort(), Object.keys(want).sort());
    for (const k in want) assert.deepStrictEqual(got[k], want[k], `${f} ${k}`);
  }
});

test('broken dumps end in a sentence, never in a crash', async () => {
  const { parseVcd } = await import(V + 'wave-vcd.js');
  const { parseFst } = await import(V + 'wave-fst.js');
  const b = fx('uart-zlib.fst'), v = fx('uart.vcd');
  let x = 7;
  const rnd = (n) => { x = (x * 1103515245 + 12345) % 2147483648; return x % n; };
  for (let k = 0; k < 150; k++) {
    for (const [src, f] of [[b, parseFst], [v, parseVcd]]) {
      const c = src.slice(0, k % 3 ? src.length : 1 + rnd(src.length));
      for (let i = 0; i < 4; i++) c[rnd(c.length)] = rnd(256);
      try { const w = f(c); w.signals(w.vars.map((q) => q.id)); } catch (e) { assert.ok(!(e instanceof TypeError || e instanceof ReferenceError), e.stack); }
    }
  }
  assert.throws(() => parseFst(b.slice(0, 340)), /cut off|not finished/);
  assert.throws(() => parseVcd(enc('hello')), /not a VCD/);
});

test('a dump over the limit is cut, and says so', async () => {
  const { parseVcd } = await import(V + 'wave-vcd.js');
  let s = HEAD;
  for (let i = 0; i < 500; i++) s += `#${i}\n${i & 1}!\n`;
  const w = parseVcd(enc(s), undefined, 100);
  assert.ok(w.cut && w.notes.some((n) => /too large/.test(n)));
  assert.ok(w.signals([0])[0].n <= 102);
});

test('bus values in every number format', async () => {
  const { SignalBuilder, format, changeAt } = await import(V + 'wave-data.js');
  const s = new SignalBuilder('bus', 40);
  const put = (t, bits) => s.bus(t, (k) => '01xz'.indexOf(bits[bits.length - 1 - k] || '0'));
  put(0, '1'.repeat(40)); put(1, (0x12345678).toString(2)); put(2, 'z'.repeat(40)); put(3, `x${'0'.repeat(38)}1`); put(4, '0'.repeat(8) + '01001000' + '01101001');
  const sig = s.done(), all = (r) => Array.from({ length: 5 }, (_, i) => format(sig, i, r));
  assert.deepStrictEqual(all('hex'), ['ffffffffff', '0012345678', 'z', 'x000000001', '0000004869']);
  assert.deepStrictEqual(all('dec').slice(0, 2), ['1099511627775', '305419896']);
  assert.strictEqual(format(sig, 0, 'signed'), '-1');
  assert.strictEqual(format(sig, 3, 'dec'), 'x');
  assert.strictEqual(format(sig, 4, 'ascii'), '"Hi"');
  assert.strictEqual(format(sig, 0, 'bin').length, 40);
  assert.deepStrictEqual([-1, 0, 2.5, 99].map((t) => changeAt(sig, new Float64Array([0, 1, 2, 3, 4]), t)), [-1, 0, 2, 4]);
});

test('times and frequencies read well', async () => {
  const { fmtTime, fmtFreq, parseTimescale } = await import(V + 'wave-data.js');
  assert.strictEqual(fmtTime(2.495e-6), '2.495 µs');
  assert.strictEqual(fmtTime(0), '0');
  assert.strictEqual(fmtTime(1e-9), '1 ns');
  assert.strictEqual(fmtTime(-3.5e-3), '-3.5 ms');
  assert.strictEqual(fmtFreq(1 / 10e-9), '100 MHz');
  assert.strictEqual(parseTimescale('100 fs'), 1e-13);
});

test('the first view shows clock and reset first, no parameters, no copies', async () => {
  const { parseVcd } = await import(V + 'wave-vcd.js');
  const { defaultSignals } = await import(V + 'wave-data.js');
  const w = parseVcd(fx('uart.vcd')), pick = defaultSignals(w.scopes, w.vars).map((i) => w.vars[i]);
  assert.deepStrictEqual(pick.slice(0, 2).map((v) => v.name), ['clk', 'rst_n']);
  assert.strictEqual(new Set(pick.map((v) => v.id)).size, pick.length);
  assert.ok(pick.every((v) => v.scope === 0));
});

test('drawing a million changes takes as many steps as there are pixels', async () => {
  const { runs, extent } = await import(V + 'wave-draw.js');
  const { SignalBuilder } = await import(V + 'wave-data.js');
  const n = 1e6, s = new SignalBuilder('bit', 1), times = Float64Array.from({ length: n }, (_, i) => i);
  for (let i = 0; i < n; i++) s.bit(i, i & 1);
  const sig = s.done(), v = { t0: 0, spp: n / 400, x0: 0, x1: 400 };
  let calls = 0, cover = 0;
  runs(sig, times, v, n, (a, b) => { calls++; cover += b - a; }, (a, b) => { calls++; cover += b - a; });
  assert.ok(calls < 500, `${calls} calls`);
  assert.ok(Math.abs(cover - 400) < 4, `covers ${cover} of 400 px`);
  calls = 0;
  runs(sig, times, { t0: 100, spp: 0.1, x0: 0, x1: 400 }, n, () => calls++, () => assert.fail('nothing is dense here'));
  assert.ok(calls >= 40 && calls <= 42);
  assert.deepStrictEqual([extent(sig).min, extent(sig).max], [0, 1]);
});

test('the time axis uses round steps in one unit', async () => {
  const { ticks } = await import(V + 'wave-draw.js');
  const { list } = ticks({ t0: 0, spp: 4345000 / 390, x0: 0, x1: 390 }, 1e-12);
  assert.deepStrictEqual(list.map((t) => t.label), ['0 µs', '1 µs', '2 µs', '3 µs', '4 µs']);
  assert.ok(ticks({ t0: -50, spp: 1, x0: 0, x1: 400 }, 1e-9).list.every((t) => !t.label.startsWith('-')));
});

test('Verilator: structs, enums, wide and signed buses, the same from FST and VCD', async () => {
  const { parseVcd } = await import(V + 'wave-vcd.js');
  const { parseFst } = await import(V + 'wave-fst.js');
  const want = await dump(parseVcd(fx('verilator.vcd'))), got = await dump(parseFst(fx('verilator.fst')));
  assert.ok(Object.keys(want).length > 25);
  assert.deepStrictEqual(got, want);
});

test('a dump that is nothing but time stamps is cut too', async () => {
  const { parseVcd } = await import(V + 'wave-vcd.js');
  let s = HEAD;
  for (let i = 0; i < 5000; i++) s += `#${i}\n`;
  const w = parseVcd(enc(s), () => {}, 2000);
  assert.ok(w.times.length <= 1100);
  assert.ok(w.notes.length);
});

test('a very wide bus is formatted only as far as it shows', async () => {
  const { format } = await import(V + 'wave-data.js');
  const { parseVcd } = await import(V + 'wave-vcd.js');
  const w = parseVcd(enc(`$timescale 1ns $end $scope module t $end $var wire 4096 ! w $end $upscope $end $enddefinitions $end\n#0\nb${'1010'.repeat(1024)} !\n`));
  const s = w.signals([0])[0];
  assert.strictEqual(format(s, 0, 'hex').length, 1024);
  assert.strictEqual(format(s, 0, 'hex', 9).length, 9);
});
