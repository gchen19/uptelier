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

test('Vivado: a project\u2019s log ends where the last of its runs does', async () => {
  const r = await load(`${fx('vivado.log')}\nINFO: [Common 17-206] Exiting Vivado at Thu Dec 24 18:00:00 2026...\n`);
  assert.strictEqual(new Map(r.facts).get('Ended'), 'Thu Dec 24 18:00:00 2026');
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

test('Vivado: what only repeats that it failed is no error of its own', async () => {
  const r = await load('ERROR: [DRC NSTD-1] Unspecified I/O Standard: 4 out of 4 ports\nERROR: [Vivado 12-1345] Error(s) found during DRC. Bitgen not run.\nwrite_bitstream failed\nERROR: [Common 17-39] \'write_bitstream\' failed due to earlier errors.\n');
  assert.deepStrictEqual([r.log.errors, r.log.failed], [2, 'write_bitstream']);
});

test('Vitis HLS: a failed run, one that is too slow, and its line ends on Windows', async () => {
  const { logText } = await import('../public/viewers/log-parse.js');
  const start = ['****** vitis-run v2025.1 (64-bit)', '  **** HLS Build v2025.1 6135595', "INFO: [HLS 200-1611] Setting target device to 'xc7a35t-cpg236-1'", 'INFO: [HLS 200-1510] Running: csynth_design '];
  const end = ['INFO: [HLS 200-2161] Finished Command csynth_design Elapsed time: 00:00:02; Allocated memory: 2.043 MB.', 'INFO: [HLS 200-112] Total CPU user time: 2 seconds. Total CPU system time: 2 seconds. Total elapsed time: 6.107 seconds; peak allocated memory: 154.586 MB.', ''];
  const run = (l) => load(logText(Buffer.from(l.join('\r\r\n'))));
  let r = await run([...start, "ERROR: [HLS 207-1219] expected ';' at end of declaration (f.cpp:6:13)", "ERROR: [HLS 207-3776] use of undeclared identifier 'i' (f.cpp:10:17)", ...end]);
  assert.deepStrictEqual([r.tools, r.log.errors, r.log.ended, r.log.result], [['Vitis HLS'], 2, true, null]);
  assert.deepStrictEqual([r.log.first.at, r.log.first.text], ['f.cpp:6', "expected ';' at end of declaration"]);
  const f = new Map(r.facts);
  assert.deepStrictEqual([f.get('Tool'), f.get('Device'), f.get('Run time')], ['Vitis HLS 2025.1', 'xc7a35t-cpg236-1', '6 s']);
  r = await run([...start, 'WARNING: [HLS 200-871] Estimated clock period (10.883 ns) exceeds the target (target clock period: 3.000 ns, clock uncertainty: 0.810 ns, effective delay budget: 2.190 ns).', 'INFO: [HLS 200-789] **** Estimated Fmax: 91.89 MHz', ...end]);
  assert.deepStrictEqual([r.log.errors, r.log.warnings, r.log.result.state], [0, 1, 'bad']);
  assert.deepStrictEqual(r.tiles.map((t) => [t.value, t.note]), [['10.883', 'target 3 ns'], ['91.89', '']]);
  r = await run(start);
  assert.deepStrictEqual([r.log.ended, r.log.at], [false, 'csynth_design']);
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

test('Quartus: the program that failed, and only the errors that are ones', async () => {
  const text = fx('quartus-failed.log'), r = await load(text), f = new Map(r.facts);
  assert.deepStrictEqual([r.log.failed, r.log.errors, r.log.warnings, r.log.ended], ['Analysis & Synthesis', 2, 0, true]);
  assert.deepStrictEqual(kinds(r), [['Error', '10170', 1, 'C:/work/syntax/top.v:8'], ['Error', '10112', 1, 'C:/work/syntax/top.v:1']]);
  assert.strictEqual(f.get('Run time'), '20 s', 'of the whole run');
  // Its log up to somewhere, also when the program before was done.
  const L = text.split('\n'), upTo = async (n) => (await load(L.slice(0, n).join('\n'))).log;
  let log = await upTo(12);
  assert.deepStrictEqual([log.ended, log.at], [false, 'Analysis & Synthesis']);
  log = await upTo(20);
  assert.deepStrictEqual([log.ended, log.failed], [false, 'Analysis & Synthesis']);
  // Run again in the same file, and well.
  assert.strictEqual((await load(text + fx('quartus-slow.log'))).log.failed, '');
});

test('Quartus: a run that came to its end, too slow', async () => {
  const r = await load(fx('quartus-slow.log'));
  assert.deepStrictEqual([r.log.failed, r.log.errors, r.log.critical, r.log.ended], ['', 0, 2, true]);
  assert.deepStrictEqual([r.met, r.setup.wns, r.setup.of, r.hold.wns, r.hold.of, r.pulse.wns], [false, -20.179, 'Slow 1200mV 85C', 0.155, 'Fast 1200mV 0C', -3.263]);
  assert.strictEqual(new Map(r.facts).get('Run time'), '1 min 27 s');
  assert.strictEqual(r.notes.length, 2);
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

test('LibreLane: a run that did not complete does not look clean', async () => {
  let r = await load(fx('librelane-good.log'));
  assert.deepStrictEqual([r.tools, r.log.result, r.log.ended, r.log.critical], [['LibreLane'], { head: 'The flow completed', state: 'met' }, true, 0]);
  const late = fx('librelane-late.log');
  r = await load(late);
  assert.deepStrictEqual(r.log.result, { head: 'The flow did not complete: setup and hold violations', state: 'bad' });
  assert.deepStrictEqual(r.checks.map((c) => c.rule), ['Setup violations in 3 corners: max_ss_100C_1v60, max_tt_025C_1v80, nom_ss_100C_1v60', 'Hold violations in 2 corners: max_ff_n40C_1v95, nom_tt_025C_1v80']);
  assert.strictEqual(r.notes.length, 1);
  // The error itself stands in the terminal only.
  r = await load(late.replace(/^Hold violations found.*\n(\* .*\n)+/m, ''));
  assert.strictEqual(r.log.result.head, 'The flow did not complete: setup and hold violations');
  assert.match(r.checks[1].rule, /^Hold violations: the log lacks the line/);
  r = await load(`${late}Flow complete.\n`);
  assert.deepStrictEqual(r.log.result, { head: 'The flow completed, with setup and hold violations', state: 'bad' });
  r = await load(fx('librelane-stopped.log'));
  // A warning at work, or the end: only error.log, next to it, can tell.
  assert.deepStrictEqual([r.log.result, r.log.ended, r.log.unsure], [null, false, { step: 'OpenROAD.GlobalPlacement', line: '[GPL-0301] Utilization 869.607 % exceeds 100%.' }]);
  assert.deepStrictEqual((await load("Starting\u2026\nRunning 'Checker.LintErrors' at 'runs/x/03-checker-linterrors'\u2026\n1 Lint errors found.\n")).log.result, { head: 'The flow did not get past Checker.LintErrors', state: 'bad' });
  assert.deepStrictEqual(r.checks.map((c) => c.rule), ['GPL-0301']);
  // At work: nothing is wrong yet, and a deferred error does not stop it.
  const L = late.split('\n');
  r = await load(L.slice(0, 12).join('\n'));
  assert.deepStrictEqual([r.log.result, r.log.ended], [null, false]);
  r = await load([...L.slice(0, 12), '3 Magic DRC errors found. - deferred'].join('\n'));
  assert.deepStrictEqual([r.log.result, r.log.errors], [null, 1]);
  // Run again in the same file, and well.
  assert.strictEqual((await load(late + fx('librelane-good.log'))).log.result.state, 'met');
});

test('The logs of the tools LibreLane starts', async () => {
  let r = await load(' |  yosys -- Yosys Open SYnthesis Suite  |\n Yosys 0.62\n1. Executing ABC pass.\nABC: Error: The network is combinational.\nRemoved 128 unused cells and 451 unused wires.\n');
  assert.deepStrictEqual([r.log.errors, r.log.warnings, r.log.ended], [0, 1, null], 'its Python prints no end');
  r = await load('OpenROAD v2.0\n[ERROR GPL-0301] Utilization 869.607 % exceeds 100%.\nError: gpl.tcl, 82 GPL-0301\n');
  assert.strictEqual(r.log.errors, 1);
  const magic = (n, s) => load(`Magic 8.3 revision 623 - Compiled on Tue.\n${s}[INFO] COUNT: ${n}\n`);
  assert.deepStrictEqual([(await magic(0, 'No errors found.\n')).log.result.state, (await magic(12, '')).log.result.state], ['met', 'bad']);
  r = await load('"input" in: sky130A_mr.drc:169\n    Elapsed: 0.000s  Memory: 414.00M\nWriting report database: /w/drc.klayout.lyrdb ..\nTotal elapsed: 75.690s  Memory: 438.00M\n');
  assert.deepStrictEqual([r.tools, r.log.result.head, r.log.ended, new Map(r.facts).get('Run time')], [['KLayout'], 'The result is in drc.klayout.lyrdb', true, '1 min 16 s']);
  r = await load('- V e r i l a t i o n   R e p o r t: Verilator 5.044\n- Verilator: Built from 0.030 MB sources in 2 modules, into 0.02 MB\n');
  assert.deepStrictEqual([r.tools, r.log.errors, r.log.ended], [['Verilator'], 0, true]);
  const { looksLikeToolLog } = await import('../public/viewers/log-parse.js');
  assert.ok(looksLikeToolLog(fx('opensta.rpt')), 'sta.log');
  assert.ok(!looksLikeToolLog('Startpoint: here\nthen we go on\n'));
});
