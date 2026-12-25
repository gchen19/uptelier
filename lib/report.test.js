const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const fx = (n) => fs.readFileSync(path.join(__dirname, '../e2e/fixtures/viewers', n), 'utf8');
const load = async (n) => (await import('../public/viewers/report-parse.js')).parseReport(fx(n));
const main = (r) => Object.fromEntries(r.usage.filter((u) => u.main).map((u) => [u.label, [u.used, u.total, u.pct]]));

test('Vivado timing summary: slacks, clock and the paths step by step', async () => {
  const r = await load('vivado-timing.rpt');
  assert.deepStrictEqual(r.tools, ['Vivado']);
  assert.strictEqual(r.met, false);
  assert.deepStrictEqual([r.setup.wns, r.setup.tns, r.setup.failing, r.setup.total], [-3.463, -4.14, 10, 2371]);
  assert.deepStrictEqual([r.hold.wns, r.hold.tns, r.hold.failing, r.hold.met], [0.097, 0, 0, true]);
  assert.deepStrictEqual([r.clocks[0].name, r.clocks[0].target, r.clocks[0].wns], ['clk', 200, -3.463]);
  assert.strictEqual(r.paths.length, 3);
  const p = r.paths[0], q = r.paths[1];
  assert.deepStrictEqual([p.check, p.slack, p.met, p.from, p.to, p.levels, p.logic, p.route], ['setup', -3.463, false, 'tx_shift_reg[306]/C', 'do', 1, 2.763, 1.261]);
  assert.deepStrictEqual([...new Set(p.steps.map((s) => s.part))], ['Launch clock', 'Data path', 'Capture clock']);
  const data = p.steps.filter((s) => s.part === 'Data path');
  assert.deepStrictEqual(data[0], { part: 'Data path', kind: 'cell', what: 'FDRE (Prop_fdre_C_Q)', name: 'tx_shift_reg[306]/Q', incr: 0.379, total: 4.782 });
  assert.strictEqual(data[data.length - 1].total, 8.428);
  // A cell name too long for its column puts the numbers on the next line.
  assert.ok(q.steps.some((s) => /^CARRY4 \(Prop_carry4_S\[0\]_CO\[3\]\)$/.test(s.what) && s.incr === 0.44));
  assert.strictEqual(r.paths[2].check, 'hold');
  assert.ok(r.missing.includes('maximum frequency') && r.missing.includes('resource use'), 'Fmax is not worked out from the slack');
});

test('Vivado utilisation', async () => {
  const r = await load('vivado-util.rpt');
  assert.strictEqual(r.timing, false);
  assert.strictEqual(r.met, null);
  assert.deepStrictEqual(main(r), { 'Slice LUTs': [8297, 20800, 39.89], 'Slice Registers': [5434, 41600, 13.06], 'Block RAM Tile': [29.5, 50, 59], DSPs: [4, 90, 4.44] });
  assert.strictEqual(r.cells.list[0].name, 'FDRE');
  assert.deepStrictEqual(r.missing, ['timing']);
});

test('Quartus timing: the worst corner, each path once', async () => {
  const r = await load('quartus.sta.rpt');
  assert.deepStrictEqual([r.setup.wns, r.setup.tns, r.hold.wns, r.met], [-0.538, -7.627, 0.178, false]);
  assert.deepStrictEqual([r.clocks[0].fmax, r.clocks[0].target], [159.95, 175]);
  assert.deepStrictEqual([r.paths[0].from, r.paths[0].slack, r.paths[0].delay], ['instr_rdinstrh', -0.538, 6.184]);
  const keys = r.paths.map((p) => [p.check, p.from, p.to].join());
  assert.strictEqual(new Set(keys).size, keys.length);
  assert.ok(r.paths.some((p) => p.check === 'hold'));
});

test('Quartus fitter summary', async () => {
  const { parseReport } = await import('../public/viewers/report-parse.js');
  const r = parseReport('+----------------------+\n; Fitter Summary       ;\n+-----------+----------+\n; Fitter Status ; Successful - Sun ;\n; Device ; 5CSEBA6U23I7 ;\n; Logic utilization (in ALMs) ; 2,825 / 41,910 ( 7 % ) ;\n; Total registers ; 3821 ;\n; Total DSP Blocks ; 1 / 112 ( < 1 % ) ;\n+-----------+----------+\n');
  assert.deepStrictEqual(main(r), { 'Logic utilization (in ALMs)': [2825, 41910, 7], 'Total registers': [3821, null, null], 'Total DSP Blocks': [1, 112, 1] });
  assert.ok(r.usage.find((u) => /DSP/.test(u.label)).less, 'less than one percent stays that');
});

test('ISE timing report', async () => {
  const r = await load('ise.twr');
  assert.deepStrictEqual(r.tools, ['Xilinx ISE']);
  assert.strictEqual(r.met, false);
  assert.strictEqual(r.clocks[0].fmax, 91.937);
  assert.deepStrictEqual(r.paths.map((p) => [p.check, p.slack]), [['setup', -4.211], ['hold', 0.153]]);
  assert.strictEqual(r.paths[0].steps.length, 13);
});

test('nextpnr log: the frequency after routing counts, not the estimate', async () => {
  const r = await load('nextpnr.rpt');
  assert.deepStrictEqual(r.clocks.map((c) => [c.fmax, c.target, c.met]), [[72.83, 100, false]]);
  assert.deepStrictEqual(main(r), { ICESTORM_LC: [442, 1280, 34], ICESTORM_RAM: [2, 16, 12], SB_IO: [38, 72, 52] });
  const p = r.paths[0];
  assert.deepStrictEqual([p.slack, p.delay, p.logic, p.route], [null, 13.73, 5.29, 8.44]);
  assert.strictEqual(p.steps.filter((s) => s.kind === 'net').length, 10);
  assert.ok(r.missing.includes('hold timing'));
});

test('older nextpnr log: paths without a type column', async () => {
  const r = await load('nextpnr-old.rpt');
  assert.deepStrictEqual(r.clocks.map((c) => [c.fmax, c.target, c.met]), [[208.2, 100, true], [683.53, 100, true]]);
  assert.deepStrictEqual(r.paths.map((p) => [p.from, p.to, p.delay, p.logic, p.route, p.steps.length]), [['s2_SB_DFF_Q_DFFLC.O', 's2_SB_LUT4_I3_LC.I3', 1.5, 0.9, 0.6, 3], ['m.0.0_RAM.RDATA_0', 'o[0]$sb_io.D_OUT_0', 5.8, 2.5, 3.3, 4]]);
});

test('a line of spaces as long as a book does not stop the reader', async () => {
  const { parseReport } = await import('../public/viewers/report-parse.js');
  const L = fx('vivado-timing.rpt').split('\n');
  L.splice(L.length >> 1, 0, `x${' '.repeat(3e5)}y`);
  const t = performance.now();
  assert.ok(parseReport(L.join('\n')).setup);
  assert.ok(performance.now() - t < 3000);
});

test('icetime', async () => {
  const r = await load('icetime.rpt');
  assert.deepStrictEqual([r.clocks[0].fmax, r.clocks[0].target, r.met], [163.84, 300, false], 'the verdict stands behind // in the file');
  assert.deepStrictEqual([r.paths[0].delay, r.paths[0].levels, r.paths[0].steps.length], [6.1, 2, 14]);
});

test('OpenSTA: columns by position, and no unit where the report has none', async () => {
  const r = await load('opensta.rpt');
  assert.deepStrictEqual([r.setup.wns, r.setup.tns, r.setup.unit, r.met], [-0.07, -0.31, '', false]);
  assert.strictEqual(r.hold.wns, 0.07);
  const q = r.paths[0].steps.find((s) => s.name === 'count_reg[0]/Q');
  assert.deepStrictEqual([q.incr, q.total, q.net, q.what], [0.11, 0.11, 'count[0]', 'DFF_X1']);
  assert.ok(r.paths[0].steps.some((s) => s.part === 'Required' && s.name === 'library setup time' && s.incr === -0.04));
});

test('Yosys: the whole design, new and old layout', async () => {
  const { parseReport } = await import('../public/viewers/report-parse.js');
  const r = await load('yosys-stat.rpt');
  assert.strictEqual(r.cells.count, 13437);
  assert.deepStrictEqual(r.cells.sums, [{ label: 'LUTs', n: 5151 }, { label: 'Flip-flops', n: 8246 }]);
  assert.ok(!r.cells.list.some((c) => c.name === 'uart_tx'), 'a submodule is not a cell kind');
  const old = parseReport('=== top ===\n\n   Number of wires:                 14\n   Number of cells:                 12\n     SB_DFF                          4\n     SB_LUT4                         8\n\n   Chip area for module \'\\top\': 120.5\n');
  assert.deepStrictEqual([old.cells.count, old.cells.area, old.cells.sums], [12, 120.5, [{ label: 'LUTs', n: 8 }, { label: 'Flip-flops', n: 4 }]]);
});

test('other text is not a report', async () => {
  const { parseReport } = await import('../public/viewers/report-parse.js');
  for (const s of ['', 'hello', 'Slack: 5 people\nwns is good', '=== title ===\nsome words', '+---+\n; a ;\n+---+\n', fs.readFileSync(path.join(__dirname, '../README.md'), 'utf8')]) assert.strictEqual(parseReport(s), null);
});

test('reports cut anywhere never crash and never turn a failure into a pass', async () => {
  const { parseReport } = await import('../public/viewers/report-parse.js');
  for (const f of ['vivado-timing.rpt', 'quartus.sta.rpt', 'ise.twr', 'nextpnr.rpt', 'opensta.rpt', 'yosys-stat.rpt', 'icetime.rpt', 'vivado-util.rpt']) {
    const s = fx(f);
    for (let n = 0; n < s.length; n += 97) {
      const r = parseReport(s.slice(0, n));
      if (r && r.setup && r.setup.wns < 0) assert.notStrictEqual(r.met, true, `${f} at ${n}`);
    }
  }
});

test('Vivado: a table row that has slipped sideways gives no numbers, not wrong ones', async () => {
  const { parseReport } = await import('../public/viewers/report-parse.js');
  const s = fx('vivado-timing.rpt');
  const at = s.indexOf('| Intra Clock Table'), name = parseReport(s).clocks.find((c) => c.wns !== null).name;
  const bad = parseReport(s.slice(0, at) + s.slice(at).replace(name, `${name}-longer`));
  const c = bad.clocks.find((x) => x.name === `${name}-longer`);
  assert.deepStrictEqual([c.wns, c.whs, c.met], [null, null, null]);
});

test('Vivado: the reports that are neither timing nor utilisation', async () => {
  const tiles = (r) => Object.fromEntries(r.tiles.map((t) => [t.label, t.value])), table = (r, n) => r.tables.find((t) => t.title === n);
  let r = await load('vivado-hier.rpt');
  assert.deepStrictEqual(r.about, { head: 'Resources by module', state: '' });
  assert.deepStrictEqual(table(r, 'Modules').head, ['Instance', 'Module', 'Total LUTs', 'Logic LUTs', 'FFs', 'RAMB18', 'DSP Blocks'], 'columns of zeros are left out');
  assert.deepStrictEqual(table(r, 'Modules').rows, [{ cells: ['sample_top', '(top)', '97', '97', '107', '1', '4'], depth: 0 }]);
  assert.deepStrictEqual(r.missing, [], 'it does not claim to lack what it was not asked for');

  r = await load('vivado-route.rpt');
  assert.deepStrictEqual([r.tools, r.about], [['Vivado'], { head: 'Fully routed', state: 'met' }]);
  assert.deepStrictEqual(r.tables[0].rows.map((x) => [...x.cells, x.depth]), [['Logical nets', '486', 0], ['Nets not needing routing', '87', 1], ['Internally routed nets', '87', 2], ['Routable nets', '399', 1], ['Fully routed nets', '399', 2], ['Nets with routing errors', '0', 1]]);

  r = await load('vivado-power.rpt');
  assert.deepStrictEqual(tiles(r), { 'Total on the chip': '0.122', Dynamic: '0.050', Static: '0.072', 'Junction temperature': '25.6', 'Highest ambient': '84.4', Confidence: 'Medium' });
  assert.deepStrictEqual(table(r, 'Where it goes').rows[2], { cells: ['LUT as Logic', '0.002', '97', '20800', '0.47'], depth: 1 });
  assert.deepStrictEqual(table(r, 'Supplies').head, ['Source', 'Voltage (V)', 'Total (A)', 'Dynamic (A)', 'Static (A)']);
  assert.deepStrictEqual(table(r, 'What holds the confidence down').rows.map((x) => x.cells[0]), ['I/O nodes activity', 'Internal nodes activity']);

  r = await load('vivado-drc.rpt');
  assert.deepStrictEqual([r.about, r.checked], [{ head: '7 findings, 1 critical', state: 'bad' }, 'Design rules']);
  assert.deepStrictEqual(r.checks.map((c) => [c.rule, c.bad, c.count, c.items.length]), [['UCIO-1', true, 1, 1], ['CFGBVS-1', false, 1, 1], ['DPIP-1', false, 1, 0], ['DPOP-1', false, 2, 0], ['DPREG-4', false, 1, 0], ['PLIO-3', false, 1, 0]]);
  assert.match(r.checks[0].items[0].text, /^10 out of 16 .*start\.$/);
  assert.match(r.checks[1].items[0].text, /value1 is either VCCO or GND\n\nRefer to .* information\.$/, 'empty lines do not end a finding');

  r = await load('vivado-methodology.rpt');
  assert.deepStrictEqual([r.about, r.checked], [{ head: '170 findings, none critical', state: '' }, 'Methodology']);

  r = await load('vivado-cdc.rpt');
  assert.deepStrictEqual(r.about, { head: '18 clock crossings, 17 critical', state: 'bad' });
  assert.deepStrictEqual(r.checks.map((c) => [c.rule, c.severity, c.count, c.items.length, c.text]), [['CDC-1', 'Critical', 17, 17, '1-bit unknown CDC circuitry'], ['CDC-3', 'Info', 1, 1, '1-bit synchronized with ASYNC_REG property']]);
  assert.deepStrictEqual([r.checks[1].items[0].title, r.checks[1].items[0].text], ['busy_r_reg/C \u2192 busy_s_reg[0]/D', 'clk_fast \u2192 clk_slow \u00b7 synchroniser depth 2 \u00b7 Asynch Clock Groups']);

  r = await load('vivado-clocks.rpt');
  assert.deepStrictEqual(main(r), { BUFGCTRL: [2, 32, null] });
  assert.deepStrictEqual(r.tables[0].rows.map((x) => x.cells.slice(0, 3)), [['clk_fast', '2.500', '77'], ['clk_slow', '10.000', '35']]);

  r = await load('vivado-analysis.rpt');
  assert.deepStrictEqual(r.tiles.map((t) => [t.label, t.value, t.bad]), [['Slack', '-3.701', true], ['Path delay', '6.112', false], ['Logic levels', '12', false]]);
  assert.deepStrictEqual(table(r, 'Paths by logic levels').head.slice(-3), ['7', '8', '12']);

  r = await load('vivado-io.rpt');
  assert.deepStrictEqual(tiles(r), { 'User pins': '16' });
  assert.deepStrictEqual(table(r, 'Pins in use').rows.map((x) => x.cells.slice(0, 3)), [['clk_fast', 'W5', 'INPUT'], ['led[0]', 'U16', 'OUTPUT'], ['rst', 'U18', 'INPUT']]);
});

test('Vivado: nets that are not routed, no findings, a report this view does not know', async () => {
  const { parseReport } = await import('../public/viewers/report-parse.js');
  const route = fx('vivado-route.rpt');
  assert.deepStrictEqual(parseReport(route.replace(/(errors\.+ :\s+)0/, '$13')).about, { head: '3 nets have routing errors', state: 'bad' });
  assert.deepStrictEqual(parseReport(route.replace(/(fully routed nets\.+ :\s+)399/, '$1398')).about, { head: '1 net is not fully routed', state: 'bad' });
  const early = parseReport(fx('vivado-unplaced.rpt'));
  assert.deepStrictEqual([early.about, early.tiles.map((x) => [x.label, x.value, x.bad])], [{ head: 'Not placed or routed yet', state: '' }, [['Nets with no placed pins', '569', false]]]);
  assert.deepStrictEqual(early.checks[0].items.map((x) => [x.title, x.text]), [['clk_fast_IBUF', 'Unplaced Pin: clk_fast_IBUF_BUFG_inst/I'], ['led_OBUF[0]', 'Unplaced Pin: led_reg[0]/Q']]);
  const failed = parseReport(fx('vivado-unplaced.rpt').replace(/( {5})0 :/, '$19 :'));
  assert.deepStrictEqual([failed.about.head, failed.checks[0].bad], ['6 nets have routing errors', true]);
  assert.match(parseReport(fx('vivado-io.rpt')).notes[0], /^13 of the 16 user pins have no place yet/);
  assert.deepStrictEqual(parseReport(fx('vivado-hier.rpt')).notes, ['LUTRAMs, SRLs, RAMB36: 0 in every module.']);
  assert.match(parseReport(fx('vivado-analysis.rpt')).tables[0].note, /412 worst/);
  assert.ok(parseReport(fx('vivado-clocks.rpt')).tables[0].head.includes('Regions with loads'));
  const drc = fx('vivado-drc.rpt'), head = drc.slice(0, drc.indexOf('Report DRC'));
  assert.deepStrictEqual(parseReport(`${drc.slice(0, drc.indexOf('+-----')).replace('found: 7', 'found: 0')}\r\n2. REPORT DETAILS\r\n-----------------\r\n`).about, { head: 'Nothing found', state: 'met' });
  const r = parseReport(`${head}Something Else\r\n`);
  assert.deepStrictEqual([r.tools, r.unread, r.about, r.missing], [['Vivado'], true, null, []]);
  const deep = parseReport(fx('vivado-hier.rpt').replace(/(\| sample_top .*\r\n)/, (x) => x + x.replace('sample_top', '  u_core  ').replace('(top)', ' core')));
  assert.deepStrictEqual(deep.tables[0].rows.map((x) => [x.cells[0], x.depth]), [['sample_top', 0], ['u_core', 1]]);
});

test('Yosys: the cells of a chip\u2019s library stand under "submodules"', async () => {
  const r = await load('yosys-ice40.log.rpt');
  assert.strictEqual(r.cells.count, 672);
  assert.deepStrictEqual(r.cells.sums, [{ label: 'LUTs', n: 331 }, { label: 'Flip-flops', n: 191 }, { label: 'Block RAMs', n: 4 }, { label: 'DSPs', n: 1 }]);
  assert.ok(!r.cells.list.some((c) => c.name === 'sample_top'));
});

test('Vivado: a report cut off anywhere is never better than the whole one', async () => {
  const { parseReport } = await import('../public/viewers/report-parse.js');
  for (const n of ['drc', 'cdc', 'route', 'methodology', 'power', 'hier', 'clocks', 'analysis', 'io']) {
    const text = fx(`vivado-${n}.rpt`), whole = text.trimEnd().length;
    for (let i = 0; i < whole; i += 7) {
      const r = parseReport(text.slice(0, i));
      if (!r || !r.about) continue;
      if (n !== 'route') assert.notStrictEqual(r.about.state, 'met', `${n} at ${i}`);
      if (n === 'drc' || n === 'cdc') assert.doesNotMatch(r.about.head, /none critical/, `${n} at ${i}: ${r.about.head}`);
      if (n === 'route' && r.about.state === 'met') assert.ok(/routing errors\.+ :\s+0 :/.test(text.slice(0, i)), `route at ${i}`);
    }
  }
});
