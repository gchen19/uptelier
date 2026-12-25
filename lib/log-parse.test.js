'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// Real runs, shortened; vivado-failed.log is written after Vivado's own wording.
const FIX = path.join(__dirname, '..', 'e2e', 'fixtures', 'viewers');
const fx = (n) => fs.readFileSync(path.join(FIX, n), 'utf8');
const load = async (t) => (await import('../public/viewers/report-parse.js')).parseReport(t);
const kinds = (r) => r.checks.map((c) => [c.severity, c.rule, c.count, c.items[0].at]);

test('Vivado: a run that came to its end', async () => {
  const r = await load(fx('vivado.log'));
  assert.deepStrictEqual(r.tools, ['Vivado']);
  assert.deepStrictEqual([r.log.errors, r.log.critical, r.log.warnings, r.log.ended, r.log.first, r.log.failed], [0, 0, 3, true, null, '']);
  assert.deepStrictEqual(kinds(r).map((k) => k[1]), ['Synth 8-7080', 'Place 30-87', 'Route 35-328']);
  // The last of its estimates, and that it is one.
  assert.deepStrictEqual([r.setup.wns, r.setup.tns, r.hold.wns, r.met], [-3.705, -322.69, 0.084, false]);
  assert.match(r.setup.of, /router.s estimate/);
  assert.deepStrictEqual(r.tables[0].rows.map((x) => x.cells.slice(0, 2)), [['synth_design', '39 s'], ['report_timing_summary', '6 s'], ['opt_design', '9 s'], ['place_design', '12 s'], ['route_design', '21 s']]);
  assert.deepStrictEqual([r.cells.list.length, r.cells.list[2]], [14, { name: 'DSP48E1', n: 4 }]);
  assert.deepStrictEqual(r.tiles.map((t) => [t.label, t.value, t.bad]), [['Nets not routed', '0', false]]);
  const f = new Map(r.facts);
  assert.deepStrictEqual([f.get('Tool'), f.get('Design'), f.get('Device'), f.get('Ended')], ['Vivado 2025.1', 'sample_top', 'xc7a35tcpg236-1', 'Thu Dec 24 17:01:10 2026']);
});

test('Vivado: a failed run', async () => {
  const text = fx('vivado-failed.log'), r = await load(text), L = text.split('\n');
  assert.deepStrictEqual([r.log.failed, r.log.errors, r.log.critical, r.log.warnings], ['synth_design', 2, 1, 2]); // as Vivado counts them
  assert.match(text, /2 Warnings, 1 Critical Warnings and 2 Errors encountered/);
  assert.deepStrictEqual(r.log.first, { text: 'module \'fifo_sync\' not found', at: 'C:/work/chip/src/sample_top.v:77', line: 15 });
  assert.match(L[15], /fifo_sync/);
  // Put right and run again in the same session: the errors stay counted.
  const again = await load(`${text}synth_design completed successfully\n`);
  assert.deepStrictEqual([again.log.failed, again.log.errors], ['', 2]);
  const w = r.checks.find((c) => c.rule === 'Synth 8-689');
  assert.deepStrictEqual([w.count, w.bad, w.items.map((x) => x.at.slice(-3))], [2, false, [':41', ':58']]);
});

test('A log is only said to lack its end when its beginning is there', async () => {
  const text = fx('vivado.log'), L = text.split('\n');
  let r = await load(L.slice(0, 90).join('\n'));
  assert.deepStrictEqual([r.log.ended, r.log.at], [false, 'synth_design']);
  r = await load(L.slice(0, L.findIndex((s) => /^Phase 2 Router/.test(s)) + 1).join('\n'));
  assert.deepStrictEqual([r.log.ended, r.log.at], [false, 'Phase 2 Router Initialization']);
  assert.strictEqual((await load(L.slice(30, 90).join('\n'))).log.ended, null);
  // A second session in the same file.
  assert.strictEqual((await load(text + L.slice(0, 40).join('\n'))).log.ended, false);
});

test('Yosys, Verilator, cocotb', async () => {
  let r = await load(fx('yosys-run.log'));
  assert.deepStrictEqual([r.tools, r.log.ended, r.log.warnings, kinds(r)[0][3]], [['Yosys'], true, 2, 'good.v:7']);
  r = await load(fx('verilator.log'));
  assert.deepStrictEqual(kinds(r), [['Warning', 'DECLFILENAME', 1, 'good.v:1'], ['Error', 'Can\'t find definition of variable: \'undriven\'', 1, 'good.v:7']]);
  r = await load(fx('cocotb.log'));
  assert.deepStrictEqual(r.log.result, { head: '2 of 2 tests failed', state: 'bad' });
  assert.match(r.log.first.text, /^test_c\.ok_one failed: ValueError: Unable/);
  assert.strictEqual(r.log.first.at, '/home/me/chip/tb/test_c.py:5');
  assert.deepStrictEqual((await load('** TESTS=3 PASS=3 FAIL=0 SKIP=0 **')).log.result, { head: 'All 3 tests passed', state: 'met' });
});

test('nextpnr: a clock that is too slow is told by the timing, not as an error', async () => {
  const r = await load(`Info: Packing constants..\nERROR: Max frequency for clock 'clk': 194.33 MHz (FAIL at 300.00 MHz)\n1 warning, 1 error\n\nInfo: Program finished normally.\n`);
  assert.deepStrictEqual([r.met, r.log.errors, r.log.ended], [false, 0, true]);
});

test('The ways the other tools write a message', async () => {
  for (const [line, tool, sev, id, at, text] of [
    ['Error (10170): Verilog HDL syntax error at top.v(12) near text ";" File: C:/x y/top.v Line: 12', 'Quartus', 'Error', '10170', 'C:/x y/top.v:12', 'Verilog HDL syntax error at top.v(12) near text ";"'],
    ['Critical Warning (332148): Timing requirements not met', 'Quartus', 'Critical warning', '332148', '', 'Timing requirements not met'],
    ['[WARNING STA-0366] port clk not found.', 'OpenROAD', 'Warning', 'STA-0366', '', 'port clk not found.'],
    ['# ** Error: (vsim-3033) tb/top.sv(12): Instantiation failed.', 'ModelSim / Questa', 'Error', 'vsim-3033', 'tb/top.sv:12', 'Instantiation failed.'],
    ['UVM_ERROR tb/scb.sv(40) @ 120: uvm_test_top.env.scb [SCB] mismatch', 'UVM', 'Error', 'SCB', 'tb/scb.sv:40', 'mismatch'],
    ['a.vhd:3:94:@5ns:(assertion failure): done', 'GHDL', 'Error', 'done', 'a.vhd:3', 'done'],
    ['good.v:7: error: Unable to elaborate', 'Icarus Verilog', 'Error', 'Unable to elaborate', 'good.v:7', 'Unable to elaborate'],
    ['ERROR:Xst:2927 - Source file does not exist', 'Xilinx ISE', 'Error', 'Xst:2927', '', 'Source file does not exist'],
    ['ERROR: [HLS 200-70] Compilation errors found', 'Vitis HLS', 'Error', 'HLS 200-70', '', 'Compilation errors found'],
  ]) {
    const r = await load(line);
    assert.ok(r, line);
    assert.deepStrictEqual([r.tools, r.checks.length], [[tool], 1], line);
    const c = r.checks[0];
    assert.deepStrictEqual([c.severity, c.rule, c.items[0].at, c.items[0].text], [sev, id, at, text], line);
  }
  assert.deepStrictEqual((await load('Netgen 1.5.133\nResult: Netlists do not match.\nLVS Done.')).log.result, { head: 'The netlists do not match', state: 'bad' });
});

test('Messages that differ in names and numbers only are one kind', async () => {
  const r = await load(` Yosys 0.33\nWarning: Wire top.\\a1 is used but has no driver.\nWarning: Wire top.\\b22 is used but has no driver.\nWarning: Resizing cell port\n`);
  assert.deepStrictEqual(r.checks.map((c) => c.count), [2, 1]);
});

test('Other logs are not taken for a tool\u2019s', async () => {
  const { looksLikeToolLog, logText } = await import('../public/viewers/log-parse.js');
  for (const s of ['', '2026-12-25 12:00:01 ERROR: db down\n', 'npm ERR! code 1\nERROR: failed\n', 'main.c:3: error: expected ;\n', 'We ran Vivado v2025.1 and it said ERROR: [Synth 8-439]\n',
    '[ERROR] build failed\n', '[INFO AB-1234] ticket\n', 'Warning: deprecated\n', '<30>Dec 25 host yosys -- hello\n']) assert.strictEqual(looksLikeToolLog(s), false, s);
  assert.strictEqual(await load('ERROR: failed\n'), null);
  for (const f of ['vivado.log', 'vivado-failed.log', 'yosys-run.log', 'verilator.log', 'cocotb.log']) assert.ok(looksLikeToolLog(fx(f)), f);
  // From PowerShell's ">", with colours, and with a line written over itself.
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('%Error: a.v:1:2: bad\r\n', 'utf16le')]);
  assert.strictEqual(looksLikeToolLog(logText(utf16)), true);
  assert.strictEqual(logText(Buffer.from('\x1b[31mERROR\x1b[0m: x\r\n 10%\r 50%\r100%\r\nend')), 'ERROR: x\n100%\nend');
});

test('A long log, and lines meant to be slow, are read in time', async () => {
  const v = fx('vivado.log');
  let t = Date.now();
  const r = await load(v.repeat(600)); // 10 MB
  assert.strictEqual(r.log.warnings, 1800);
  assert.ok(r.checks.every((c) => c.items.length <= 200 && c.count === 600));
  assert.ok(Date.now() - t < 8000, `${Date.now() - t} ms`);
  for (const c of [' ', 'error ', 'a:', ' File: x Line: ', '"a.b" ', ' cocotb.regression x']) for (const pre of ['', 'ERROR: ', '** Error: ']) {
    t = Date.now();
    await load(v + Array(30).fill(pre + c.repeat(5000 / c.length)).join('\n'));
    assert.ok(Date.now() - t < 4000, `${pre}${c}: ${Date.now() - t} ms`);
  }
});
