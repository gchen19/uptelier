'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const load = () => import('../public/viewers/floorplan-parse.js');
const fx = (n) => fs.readFileSync(path.join(__dirname, '..', 'e2e', 'fixtures', 'viewers', n), 'utf8');
const near = (a, b, d = 0.01) => assert.ok(Math.abs(a - b) <= d, `${a} is not ${b}`);
const overlaps = (r, ok = () => true) => {
  const out = [];
  for (let i = 0; i < r.length / 4; i++) for (let j = i + 1; j < r.length / 4; j++) if (ok(i) && ok(j) && r[i * 4] < r[j * 4 + 2] && r[j * 4] < r[i * 4 + 2] && r[i * 4 + 1] < r[j * 4 + 3] && r[j * 4 + 1] < r[i * 4 + 3]) out.push([i, j]);
  return out;
};

test('floorplan: nextpnr puts every cell in its tile, none over another', async () => {
  const { parseNextpnr, build, KINDS, describe, find } = await load();
  const d = parseNextpnr(JSON.parse(fx('routed.json'))), b = build(d);
  assert.deepStrictEqual([d.design, d.part, b.info.cells, b.info.unplaced, b.info.box], ['top', 'ice40 up5k sg48', 132, 0, [0, 0, 26, 32]]);
  assert.deepStrictEqual(Object.fromEntries(KINDS.map((k, i) => [k, b.info.counts[i]])), { Logic: 19, Registers: 89, Memory: 1, DSP: 1, 'I/O': 19, Clocking: 3, Other: 0 });
  d.cells.forEach((c, i) => { const [x0, y0, x1, y1] = b.rects.subarray(i * 4, i * 4 + 4); assert.ok(x0 >= c.x && x1 <= c.x + 1 && y0 >= c.y && y1 <= c.y + c.h && x1 > x0 && y1 > y0, c.name); });
  assert.deepStrictEqual(overlaps(b.rects), []);
  assert.deepStrictEqual(b.info.blocks, [{ name: '', count: 90 }, { name: 'u_fifo', count: 42 }]);
  const ram = find(d, 'u_fifo.mem.0.0_ram').list[0], what = describe(d, ram.i);
  assert.deepStrictEqual([what.kind, what.place], ['Memory', 'X19 Y3 ram']);
  assert.ok(what.from.length > 5 && what.to.length === 8, `${what.from.length} ${what.to.length}`);
  assert.deepStrictEqual(what.from.filter((c) => c.wide).map((c) => c.name), ['$gbuf_clk$SB_IO_IN_$glb_clk'], 'a clock is named, not drawn');
});

test('floorplan: the paths of nextpnr\u2019s report, and not those of another run', async () => {
  const { parseNextpnr, nextpnrPaths, pathList } = await load();
  const j = JSON.parse(fx('routed.json')), rep = JSON.parse(fx('routed-report.json')), d = parseNextpnr(j);
  const r = nextpnrPaths(rep, d);
  assert.strictEqual(r.stale, false);
  assert.deepStrictEqual(r.paths.map((p) => [p.from, p.to]).slice(0, 2), [['clk', 'clk'], ['pins', 'clk']]);
  near(r.paths[0].mhz, rep.fmax['clk$SB_IO_IN_$glb_clk'].achieved);
  near(r.paths[0].slack, 1000 / 48 - 1000 / rep.fmax['clk$SB_IO_IN_$glb_clk'].achieved);
  assert.strictEqual(r.paths[1].slack, null, 'a path with no goal has no slack');
  d.paths = r.paths;
  near(pathList(d)[0].hops.reduce((s, h) => s + h.delay, 0), r.paths[0].total, 1e-6);
  for (const c of Object.values(j.modules.top.cells)) c.attributes.NEXTPNR_BEL = c.attributes.NEXTPNR_BEL.replace(/^X(\d+)/, (_, x) => `X${25 - x}`);
  assert.deepStrictEqual(nextpnrPaths(rep, parseNextpnr(j)), { stale: true, paths: [] });
  assert.strictEqual(nextpnrPaths({ speed: 1 }, d), null);
});

test('floorplan: names of places in other families', async () => {
  const { slot, kindOf, KINDS } = await load();
  for (const names of [
    ['SLICEA.K0', 'SLICEA.FF0', 'SLICEA.K1', 'SLICEA.FF1', 'SLICED.K0', 'SLICED.FF1'], ['LUT0', 'DFF0', 'MUX0', 'LUT7', 'DFF7'], ['PIOA', 'PIOB', 'PIOC', 'PIOD'], ['io0', 'io1', 'gb'],
    ['SLICEL.A6LUT', 'SLICEL.A5LUT', 'SLICEL.AFF', 'SLICEL.A5FF', 'SLICEL.CARRY4', 'SLICEL.D6LUT', 'SLICEL.DFF'], ['SLICEL.H6LUT', 'SLICEL.HFF', 'SLICEL.HFF2', 'SLICEL.CARRY8'],
  ]) {
    const r = names.map((n) => slot(n, true));
    assert.ok(r.every((x) => x && x.every((v) => v >= 0 && v <= 1.0001) && x[2] > x[0] && x[3] > x[1]), JSON.stringify([names, r]));
    assert.deepStrictEqual(overlaps(Float32Array.from(r.flatMap(([a, b, c, e]) => [a + 1e-4, b + 1e-4, c - 1e-4, e - 1e-4]))), [], names.join());
  }
  assert.strictEqual(slot('MULT18_1', true), null);
  const kinds = { Logic: 'LUT6 LUT4 CARRY4 CARRY8 MUXF7 TRELLIS_COMB CCU2D ALU RAMD64E SRL16E SRLC32E MUX2_LUT5 TRELLIS_RAMW', Registers: 'FDRE FDCE FDSE FDPE LDCE TRELLIS_FF DFFR DFFS OXIDE_FF', Memory: 'RAMB18E1 RAMB36E2 URAM288 FIFO36E1 DP16KD DP8KC PDPW16KD ICESTORM_RAM ICESTORM_SPRAM DP SDPB', DSP: 'DSP48E1 DSP48E2 MULT18X18D ICESTORM_DSP MULT9X9 ALU54B', 'I/O': 'IBUF OBUF OBUFT IOBUF IBUFDS TRELLIS_IO SB_IO SEIO33_CORE', Clocking: 'BUFG BUFGCE BUFGCTRL BUFR MMCME2_ADV PLLE2_ADV SB_GB DCCA EHXPLLL ICESTORM_PLL OSCH rPLL' };
  for (const [k, list] of Object.entries(kinds)) for (const t of list.split(' ')) assert.strictEqual(KINDS[kindOf(t)], k, t);
});

test('floorplan: what the Vivado script writes', async () => {
  const { parseExport, build, looksLikeFloorplan, describe, find } = await load();
  const text = fx('vivado.floorplan');
  assert.ok(looksLikeFloorplan(text) && !looksLikeFloorplan('{"a":1}'));
  const d = parseExport(text), b = build(d);
  assert.deepStrictEqual(b.info.notes, []);
  assert.deepStrictEqual([b.info.part, b.info.box, [...b.info.counts]], ['xc7a35tcpg236-1', [0, -155, 115, 1], [4, 6, 1, 4, 7, 2, 0]]);
  // Sixteen clock buffers in one tile are still wide enough to hit.
  const buf = d.cells.findIndex((c) => c.type === 'BUFG');
  assert.ok(b.rects[buf * 4 + 2] - b.rects[buf * 4] > 0.15);
  assert.deepStrictEqual(overlaps(b.rects), []);
  assert.ok(d.cells.every((c) => c.y <= 0 && c.row === -c.y));
  const ram = d.cells.findIndex((c) => /^RAMB/.test(c.type));
  assert.strictEqual(d.cells[ram].h, 5, 'a block RAM reaches over five rows');
  assert.ok(describe(d, ram).place.startsWith(d.cells[ram].loc));
  assert.strictEqual(find(d, d.cells[ram].loc).list[0].i, ram, 'found by its place');
  assert.ok(d.paths[0].hops.length > 1 && d.paths[0].slack < 0);
  assert.strictEqual(parseExport(text.replace(/\n/g, '\r\n')).cells.length, d.cells.length);
  assert.throws(() => parseExport('hearthbay-floorplan\t2\n'), /newer script/);
  assert.throws(() => parseExport('hearthbay-floorplan\t1\nend\n'), /No cell/);
});

test('floorplan: Quartus counts rows from below and places in a tile from above', async () => {
  const { parseExport, build, describe, pathList, KINDS } = await load();
  const cell = (name, type, kind, x, y, n) => ['cell', name, type, x, y, 0, 1, n === null ? 'CLKCTRL_G0' : `N${n}`, n === null ? 'CLKCTRL_G0' : `${kind}_X${x}_Y${y}_N${n}`, kind].join('\t');
  const file = (part, cells, more = []) => ['hearthbay-floorplan\t1', 'info\ttool\tQuartus 23.1std.1', `info\tpart\t${part}`, 'info\trows\tup', 'info\tnowhere\t1', 'info\tcorner\tSlow 1200mV 85C Model', ...cells, ...more, 'end'].join('\n');
  const cells = [
    cell('u|a[0]~1', 'fiftyfivenm_lcell_comb', 'LCCOMB', 22, 3, 0), cell('u|a[0]', 'fiftyfivenm_ff', 'FF', 22, 3, 1), cell('u|a[15]~1', 'fiftyfivenm_lcell_comb', 'LCCOMB', 22, 3, 30),
    cell('v|mem|ram_block1a0', 'fiftyfivenm_ram_block', 'M9K', 26, 12, 0), cell('v|m|mac_mult1', 'fiftyfivenm_mac_mult', 'DSPMULT', 21, 12, 0), cell('v|m|mac_out2', 'fiftyfivenm_mac_out', 'DSPOUT', 21, 12, 2),
    cell('clk~input', 'fiftyfivenm_io_ibuf', 'IOIBUF', 0, 6, 15), cell('par~output', 'fiftyfivenm_io_obuf', 'IOOBUF', 31, 6, 23), cell('clk~inputclkctrl', 'fiftyfivenm_clkctrl', 'CLKCTRL', 0, 9, null),
  ];
  const d = parseExport(file('10M08DAF484C8G', cells, ['path\t-1.439\tclk\tu|a[0]\tu|a[15]\t4.000\t5.154\t1\tfast', 'hop\tu|a[0]\t\t0\tcell', 'hop\tu|a[0]~1\tdataa\t1.044\twire', 'hop\tu|a[0]~1\tcout\t0.554\tcell']));
  const b = build(d), rect = (i) => [...b.rects.slice(i * 4, i * 4 + 4)];
  assert.deepStrictEqual([...b.kinds].map((k) => KINDS[k]), ['Logic', 'Registers', 'Logic', 'Memory', 'DSP', 'DSP', 'I/O', 'I/O', 'Clocking']);
  assert.ok(rect(0)[1] > rect(2)[3] && rect(0)[1] > 3.8 && rect(2)[1] >= 3, 'N0 is not at the top of its tile');
  assert.ok(rect(1)[0] > rect(0)[2] && Math.abs(rect(1)[1] - rect(0)[1]) < 1e-5, 'a register is not beside its table');
  assert.ok(rect(4)[2] <= rect(5)[0] || rect(4)[1] >= rect(5)[3] || rect(5)[1] >= rect(4)[3], 'a multiplier under its output');
  assert.deepStrictEqual(b.info.box, [0, 0, 32, 26]);
  assert.ok(b.info.ground.some((g) => g.kind === 2 && g.x === 26 && g.y === 1 && g.step === 1 && g.n === 24));
  // As many blocks of logic, memory and DSP as Quartus counts for each chip.
  for (const [part, want] of [['10M08DAF484C8G', [504, 42, 24]], ['10M16DAF484C7G', [990, 61, 45]], ['10M25DAF484C7G', [1560, 75, 55]], ['10M50DAF484C7G', [3110, 182, 144]], ['10M02SCU324C8G', [504, 42, 24]], ['10M40DAF672C7G', [3110, 182, 144]]]) {
    const { info } = build(parseExport(file(part, cells)));
    assert.deepStrictEqual([0, 2, 3].map((k) => info.ground.filter((g) => g.kind === k).reduce((s, g) => s + g.n, 0)), want, part);
    assert.strictEqual(info.remarks.some((r) => /may use (144|2523) of the/.test(r)), /10M02|10M40/.test(part), part);
  }
  assert.deepStrictEqual(b.info.blocks.map((x) => [x.name, x.count]), [['', 3], ['u', 3], ['v', 3]].sort((x, y) => y[1] - x[1]));
  assert.match(b.info.remarks[0], /^1 cell is not drawn/);
  assert.deepStrictEqual(b.info.notes, []);
  assert.strictEqual(describe(d, 0).place, 'LCCOMB_X22_Y3_N0');
  assert.strictEqual(describe(d, 0).type, 'lcell_comb');
  const [p] = pathList(d);
  assert.deepStrictEqual([p.from, p.to, p.slack, p.goal, p.total, p.hops.map((h) => [h.name, h.delay, h.wire])], ['fast', 'clk', -1.439, 4, 5.154, [['u|a[0]', 0, false], ['u|a[0]~1', 1.044, true], ['u|a[0]~1', 0.554, false]]]);
  // A chip that nobody has measured: its size is not made up.
  assert.strictEqual(build(parseExport(file('5CSEBA6U23I7', [cell('q', 'cyclonev_ff', 'FF', 40, 9, 59), cell('w', 'cyclonev_lcell_comb', 'LABCELL', 40, 9, 57)]))).info.whole, false);
});

// The script in a real Tcl, with stand-ins for what quartus_sta offers.
const tclsh = !spawnSync('tclsh', { input: 'exit', encoding: 'utf8' }).error;
test('floorplan: the Quartus script writes what the view reads', { skip: tclsh ? false : 'no tclsh here' }, async (t) => {
  const { parseExport, describe, pathList } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-qfp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'fake.tcl'), String.raw`
set quartus(version) "Version 23.1std.1 Build 993 SC Lite Edition"
set quartus(args) [lrange $argv 1 end]
set opened 0
proc is_project_open {} { return $::opened }
proc project_open {args} { if {[lindex $args end] ne "top"} { error "ERROR: Project does not exist: [lindex $args end]." }; set ::opened 1 }
proc project_close {} {}
proc get_current_revision {} { return top }
proc get_global_assignment {args} { return 10M08DAF484C8G }
proc timing_netlist_exist {} { return 0 }
foreach c {create_timing_netlist read_sdc update_timing_netlist delete_timing_netlist} { proc $c {} {} }
proc get_operating_conditions {} { return $::corner }
set corner fast
proc get_available_operating_conditions {} { return {fast slow} }
proc set_operating_conditions {c} { set ::corner $c }
proc get_operating_conditions_info {c args} { return "The $c one" }
proc foreach_in_collection {v list body} { uplevel 1 [list foreach $v $list $body] }
proc post_message {args} { puts [lindex $args end] }
proc qexit {args} { exit 3 }
set cells {
  {u|q[1]} FF_X22_Y12_N9 fiftyfivenm_ff {u|q[1]~2} LCCOMB_X22_Y12_N10 fiftyfivenm_lcell_comb {u|q[2]} FF_X9_Y24_N31 fiftyfivenm_ff
  rst~inputclkctrl CLKCTRL_G4 fiftyfivenm_clkctrl pll|c0 CLKCTRL_G3 fiftyfivenm_clkctrl pll|pll1 PLL_1 fiftyfivenm_pll lost CLKCTRL_G9 fiftyfivenm_clkctrl
}
proc get_cells {args} { set n {}; foreach {a b c} $::cells { lappend n $a }; return $n }
proc get_cell_info {cell option} { foreach {n l t} $::cells { if {$n eq $cell} { return [dict get [list -name $n -location $l -wysiwyg_type $t] $option] } }; error "no cell $cell" }
proc get_pins {args} { return [list [lindex $args end]] }
proc get_path {args} { return [list [lindex $args 1]] }
proc get_timing_paths {args} { return p }
# type, delay, place, node
set points {
  p { clksrc 0 PIN_M8 clk  cell 0.4 FF_X22_Y12_N9 {t:u|q[1]}  utco 0.2 FF_X22_Y12_N9 {t:u|q[1]}  ic 1.0 LCCOMB_X22_Y12_N10 {u|q[1]~2|dataa}  cell 0.5 LCCOMB_X22_Y12_N10 {u|q[1]~2|combout}  ic 0.3 FF_X9_Y24_N31 {u|q[2]|d}  cell 0.1 FF_X9_Y24_N31 {t:u|q[2]} }
  rst~inputclkctrl|outclk { ic 0 IOIBUF_X0_Y6_N1 a  re 0 CLK_BUFFER_X0_Y6_N3_I0 {}  re 0 CLKBUF_IN_X0_Y9_N32_I1 {}  ic 0 CLKCTRL_G4 b  cell 0 CLKCTRL_G4 c }
  pll|c0|outclk { cell 0 PLL_1 a  re 0 PLL_1 {}  re 0 PLL_BUFFER_X0_Y1_N0_I0 {}  re 0 CLKBUF_IN_X0_Y19_N31_I2 {}  ic 0 CLKCTRL_G3 b }
}
proc get_path_info {p option} {
  switch -- $option {
    -slack { return [expr {$::corner eq "slow" ? -1.439 : 0.871}] } -from { return {t:u|q[1]} } -to { return {t:u|q[2]} }
    -arrival_points { set l {}; foreach {a b c d} [dict get $::points $p] { lappend l [list $a $b $c $d] }; return $l }
    -clock_relationship { return 4.000 } -data_delay { return 2.100 } -num_logic_levels { return 1 }
    -to_clock - -from_clock { return clk }
  }
}
proc get_clock_info {c option} { return $c }
proc get_point_info {q option} { return [lindex $q [lsearch {-type -incremental_delay -location -node} $option]] }
proc get_node_info {n option} {
  if {$option eq "-name"} { return $n }
  foreach {c l t} $::cells { if {$n eq "t:$c" || [string first "$c|" $n] == 0} { return $c } }
  error "no cell"
}
source [lindex $argv 0]
`);
  const run = (...args) => spawnSync('tclsh', ['fake.tcl', path.join(__dirname, '..', 'scripts', 'quartus-floorplan.tcl'), ...args], { cwd: dir, encoding: 'utf8' });
  const r = run('top', '7');
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /6 cells and 1 paths to .*top\.floorplan/);
  const d = parseExport(fs.readFileSync(path.join(dir, 'top.floorplan'), 'utf8'));
  assert.deepStrictEqual(d.cells.map((c) => [c.name, c.x, c.y, describe(d, d.cells.indexOf(c)).place]), [
    ['u|q[1]', 22, 12, 'FF_X22_Y12_N9'], ['u|q[1]~2', 22, 12, 'LCCOMB_X22_Y12_N10'], ['u|q[2]', 9, 24, 'FF_X9_Y24_N31'],
    ['rst~inputclkctrl', 0, 9, 'CLKCTRL_G4'], ['pll|c0', 0, 19, 'CLKCTRL_G3'], ['pll|pll1', 0, 1, 'PLL_1']]);
  assert.strictEqual(d.corner, 'The slow one');
  assert.match(d.remarks[0], /^1 cell is/);
  const [p] = pathList(d);
  assert.deepStrictEqual([p.slack, p.hops.map((h) => [h.name, h.port, h.delay, h.wire])], [-1.439, [['u|q[1]', '', 0, false], ['u|q[1]', '', 0.2, false], ['u|q[1]~2', 'dataa', 1, true], ['u|q[1]~2', 'combout', 0.5, false], ['u|q[2]', 'd', 0.3, true], ['u|q[2]', '', 0.1, false]]]);
  const wrong = run('nosuch');
  assert.deepStrictEqual([wrong.status, wrong.stdout.trim()], [3, 'Hearthbay: Project does not exist: nosuch.']);
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.part')));
});

test('floorplan: a real MAX 10 design', async () => {
  const { parseExport, build, pathList, KINDS } = await load();
  const d = parseExport(fx('quartus.floorplan')), b = build(d);
  assert.deepStrictEqual(Object.fromEntries(KINDS.map((k, i) => [k, b.info.counts[i]])), { Logic: 103, Registers: 93, Memory: 1, DSP: 2, 'I/O': 5, Clocking: 3, Other: 0 });
  // Nothing over anything else, and nothing outside its tile.
  const r = (i) => b.rects.subarray(i * 4, i * 4 + 4);
  for (const t of b.tiles) for (const i of t.list) {
    const a = r(i);
    assert.ok(a[0] >= t.x && a[1] >= t.y && a[2] <= t.x + 1 && a[3] <= t.y + 1, d.cells[i].loc);
    for (const k of t.list) if (k > i) { const c = r(k); assert.ok(a[2] <= c[0] || c[2] <= a[0] || a[3] <= c[1] || c[3] <= a[1], `${d.cells[i].loc} over ${d.cells[k].loc}`); }
  }
  for (const p of pathList(d)) assert.ok(Math.abs(p.hops.reduce((s, h) => s + h.delay, 0) - p.total) < 0.002);
  assert.strictEqual(pathList(d).length, 5);
});

test('floorplan: cut off or broken files never crash, and say that they are not whole', async () => {
  const { parseExport, parseNextpnr, nextpnrPaths, build, pathList } = await load();
  const text = fx('vivado.floorplan').trimEnd();
  for (let i = 0; i < text.length; i += 11) {
    let d;
    try { d = parseExport(text.slice(0, i)); } catch (e) { assert.match(e.message, /No cell|not a floorplan|newer script/); continue; }
    assert.match(build(d).info.notes[0], /not complete/);
    pathList(d);
  }
  for (const j of [null, {}, { modules: {} }, { modules: { a: null } }, { modules: { a: { cells: { b: { type: 'X', attributes: {} } } } } }]) assert.throws(() => parseNextpnr(j), /No cell/);
  const odd = parseNextpnr({ creator: 3, modules: { a: { cells: { __proto__x: { type: 'LUT4', attributes: { NEXTPNR_BEL: 'X1/Y2/lc0' }, connections: { A: 5, B: ['0', 7] } }, constructor: { attributes: { NEXTPNR_BEL: 'nowhere' } }, z: 4 } } } });
  assert.deepStrictEqual([odd.cells.length, odd.unplaced], [1, 1]);
  build(odd);
  assert.strictEqual(nextpnrPaths({ critical_paths: [null, { path: [null, {}] }] }, odd).stale, true);
});

test('floorplan: blocks go down until the design falls into parts', async () => {
  const { blocksOf } = await load();
  const d = (names, separator = '/') => blocksOf({ separator, cells: names.map((name) => ({ name })) }).list;
  assert.deepStrictEqual(d(['top/core/a/x', 'top/core/a/y', 'top/core/b/z', 'top/core/b/w']), [{ name: 'top/core/a', count: 2 }, { name: 'top/core/b', count: 2 }]);
  assert.deepStrictEqual(d(['a', 'b', 'u/c', 'u/d']), [{ name: '', count: 2 }, { name: 'u', count: 2 }]);
  assert.deepStrictEqual(d(['u/g[1/2]/c', 'u/g[1/2]/d']), [{ name: 'u/g[1/2]', count: 2 }], 'a separator in brackets is part of the name');
  assert.deepStrictEqual(d(['$nextpnr.x', 'u.a', 'u.b'], '.'), [{ name: 'u', count: 2 }, { name: '', count: 1 }]);
});
