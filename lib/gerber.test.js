'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const V = '../public/viewers/';
const FAB = path.join(__dirname, '..', 'e2e', 'fixtures', 'viewers', 'fab');
const read = (dir) => fs.readdirSync(dir).map((name) => ({ name, bytes: new Uint8Array(fs.readFileSync(path.join(dir, name))) }));

const HEAD = '%FSLAX24Y24*%\n%MOMM*%\n%ADD10C,1.0*%\n%ADD11R,2.0X1.0*%\nG01*\n';
const near = (a, b, msg, tol = 1e-3) => assert.ok(a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < tol), `${msg || ''} ${a} != ${b}`);

async function gerber(body, head = HEAD) {
  const { parseGerber } = await import(`${V}gerber-parse.js`);
  const { hitTest } = await import(`${V}pcb-geom.js`);
  const l = parseGerber(`${head}${body}M02*\n`);
  return { ...l, on: (x, y) => hitTest(l, x, y) >= 0 };
}

test('gerber: flashes, lines and modal operations', async () => {
  const l = await gerber('D11*\nX100000Y50000D03*\nD10*\nX0Y0D02*\nX50000D01*\nY30000*\n');
  assert.equal(l.count, 2); // a pad, and one track of two pieces
  near([...l.bounds], [-0.5, -0.5, 11, 5.5]);
  assert.ok(l.on(10.9, 5.4) && !l.on(10.9, 5.6));
  assert.ok(l.on(2.5, 0.45) && l.on(5, 1.5) && !l.on(2.5, 1.5));
});

test('gerber: number formats', async () => {
  // The same pad at 1.5, 2.25 inch, leading then trailing zeros left out.
  const pad = [1.5 * 25.4 - 0.508, 2.25 * 25.4 - 0.508, 1.5 * 25.4 + 0.508, 2.25 * 25.4 + 0.508];
  const a = await gerber('D10*\nX15000Y22500D03*\n', '%FSLAX24Y24*%\n%MOIN*%\n%ADD10C,0.04*%\n');
  const b = await gerber('D10*\nX015Y0225D03*\n', '%FSTAX24Y24*%\n%MOIN*%\n%ADD10C,0.04*%\n');
  near([...a.bounds], pad); near([...b.bounds], pad);
  // Incremental, and the G70 / G54 forms of old files.
  const c = await gerber('G70*\nG54D10*\nX10000Y10000D02*\nX5000Y12500D03*\n', '%FSLIX24Y24*%\n%ADD10C,0.04*%\n');
  near([...c.bounds], pad);
});

test('gerber: arcs in both quadrant modes', async () => {
  // A quarter circle around (0,0) from (10,0) to (0,10).
  const multi = await gerber('G75*\nD10*\nX100000Y0D02*\nG03*\nX0Y100000I-100000J0D01*\n');
  const single = await gerber('G74*\nD10*\nX100000Y0D02*\nG03*\nX0Y100000I100000J0D01*\n');
  for (const l of [multi, single]) {
    assert.ok(l.on(7.07, 7.07) && !l.on(5, 5));
    near([...l.bounds], [-0.5, -0.5, 10.5, 10.5]);
  }
  // The long way round, and a full circle.
  const long = await gerber('G75*\nD10*\nX100000Y0D02*\nG02*\nX0Y100000I-100000J0D01*\n');
  assert.ok(!long.on(7.07, 7.07) && long.on(-7.07, -7.07));
  const full = await gerber('G75*\nD10*\nX100000Y0D02*\nG03*\nX100000Y0I-100000J0D01*\n');
  near([...full.bounds], [-10.5, -10.5, 10.5, 10.5]);
});

test('gerber: regions, clear polarity and holes that do not clear', async () => {
  const l = await gerber('G36*\nX0Y0D02*\nX200000D01*\nY200000D01*\nX0D01*\nY0D01*\nG37*\n%LPC*%\nD10*\nX100000Y100000D03*\n%LPD*%\n%ADD12C,3.0X1.0*%\nD12*\nX50000Y50000D03*\n');
  assert.ok(l.on(15, 15));
  assert.ok(!l.on(10, 10), 'the clear flash erases the pour');
  assert.ok(l.on(5, 5), 'the hole of a pad shows the pour below it');
  near([...l.bounds], [0, 0, 20, 20]);
  // Contours of either direction fill the same way.
  const { area, flatten } = await import(`${V}pcb-geom.js`);
  const cw = await gerber('G36*\nX0Y0D02*\nY200000D01*\nX200000D01*\nY0D01*\nX0D01*\nG37*\n');
  assert.ok(area(flatten(cw.ops)[0].pts) > 0);
});

test('gerber: aperture macros', async () => {
  const { evalExpr, runMacro } = await import(`${V}gerber-parse.js`);
  const { opsBox } = await import(`${V}pcb-geom.js`);
  assert.equal(evalExpr('$1+2x$2-(4/$1)', [0, 2, 3]), 6);
  assert.equal(evalExpr('-$1x-0.5', [0, 4]), 2);
  assert.equal(evalExpr('1/0', []), 0);
  // Every primitive has the size it says.
  const size = (lines, args = []) => { const b = opsBox(runMacro(lines, args, 1)); return [b[2] - b[0], b[3] - b[1]]; };
  near(size(['1,1,$1,3,4']  , [2]), [2, 2]);
  near(size(['20,1,0.5,0,0,4,0,90']), [0.5, 4]);
  near(size(['21,1,3,1,0,0,0']), [3, 1]);
  near(size(['22,1,3,1,-1,-1,0']), [3, 1]);
  near(size(['4,1,3,0,0,4,0,0,2,0,0,0']), [4, 2]);
  near(size(['5,1,4,0,0,2,0']), [2, 2]);
  near(size(['6,0,0,10,1,1,3,0.2,12,0']), [12, 12]);
  near(size(['$2=$1x0.5', '21,1,$2,$2,0,0,0'], [4]), [2, 2]);
  // Exposure off cuts the macro only, and a thermal has four gaps.
  const l = await gerber('D10*\nX-50000Y0D02*\nX50000D01*\nD20*\nX0Y0D03*\nD21*\nX200000Y0D03*\n',
    `${HEAD}%AMDONUT*1,1,$1,0,0*1,0,$2,0,0*%\n%ADD20DONUT,8.0X4.0*%\n%AMTHERM*7,0,0,8,6,1,0*%\n%ADD21THERM*%\n`);
  assert.ok(l.on(0, 3) && !l.on(0, 1.5) && l.on(1.5, 0), 'the track shows through the hole');
  assert.ok(l.on(20 + 2.5, 2.5) && !l.on(23.5, 0) && !l.on(20, 0));
});

test('gerber: step and repeat, block apertures, load transforms', async () => {
  const sr = await gerber('%SRX3Y2I10.0J5.0*%\nD10*\nX0Y0D03*\n%SR*%\nX500000Y0D03*\n');
  assert.equal(sr.count, 7);
  near([...sr.bounds], [-0.5, -0.5, 50.5, 5.5]);
  const ab = await gerber('%ABD30*%\nD11*\nX0Y0D03*\n%LPC*%\nD10*\nX0Y0D03*\n%LPD*%\n%AB*%\nD30*\nX100000Y0D03*\n%LR90*%\nX200000Y0D03*\n%LR0*%\n%LS2*%\nD11*\nX300000Y0D03*\n');
  assert.ok(ab.on(10.8, 0.3) && !ab.on(10, 0), 'the block erases its own middle');
  assert.ok(ab.on(20.3, 0.8) && !ab.on(20.8, 0.3), 'turned a quarter');
  assert.ok(ab.on(31.8, 0.9), 'twice the size');
  const lm = await gerber('%AMTRI*4,1,3,0,0,4,0,0,2,0,0,0*%\n%ADD40TRI*%\n%LMX*%\nD40*\nX0Y0D03*\n');
  near([...lm.bounds], [-4, 0, 0, 2]);
  const { area, flatten } = await import(`${V}pcb-geom.js`);
  assert.ok(area(flatten(lm.ops)[0].pts) > 0, 'a mirrored pad is still filled, not a hole');
});

test('gerber: broken and hostile files end quickly', async () => {
  const { parseGerber, looksLikeGerber } = await import(`${V}gerber-parse.js`);
  assert.throws(() => parseGerber('hello world, nothing to see'), /not look like/);
  assert.throws(() => parseGerber('D10*\nX0Y0D02*\nX100Y0D01*\nM02*\n'), /aperture list/);
  assert.equal(looksLikeGerber('M48\nMETRIC\n%\n'), false);
  // Nested repeats would multiply without end; they stop at the limit.
  let body = '%ABD100*%\nD10*\nX0Y0D03*\n%AB*%\n';
  for (let i = 101; i < 110; i++) body += `%ABD${i}*%\nD${i - 1}*\n${'X0Y0D03*\n'.repeat(12)}%AB*%\n`;
  const bomb = parseGerber(`${HEAD}${body}D109*\nX0Y0D03*\nM02*\n`, { limits: { maxObjects: 50000, maxOps: 1e6 } });
  assert.ok(bomb.truncated && bomb.count <= 50000);
  // Cut and shuffled real files: any result or a clear error, never a hang.
  const src = fs.readFileSync(path.join(FAB, 'blinky-F_Cu.gbr'), 'latin1');
  for (let i = 0; i < 300; i++) {
    const a = (i * 7919) % src.length, b = (i * 104729) % src.length;
    try { parseGerber(i % 2 ? src.slice(0, a) : src.slice(0, Math.min(a, b)) + src.slice(Math.max(a, b))); } catch (e) { assert.ok(e instanceof Error && !(e instanceof TypeError) && !(e instanceof RangeError), e.stack); }
  }
});

test('excellon: dialects', async () => {
  const { parseExcellon, looksLikeExcellon } = await import(`${V}excellon-parse.js`);
  const centre = (l, k = 0) => [(l.nums[k * 5] + l.nums[k * 5 + 2]) / 2, (l.nums[k * 5 + 1] + l.nums[k * 5 + 3]) / 2];
  // KiCad, decimals.
  const kicad = parseExcellon('M48\n; FORMAT={-:-/ absolute / metric / decimal}\n; #@! TF.FileFunction,Plated,1,2,PTH\nFMAT,2\nMETRIC\nT1C0.300\n%\nG90\nG05\nT1\nX12.5Y-3.25\nM30\n');
  near(centre(kicad), [12.5, -3.25]); assert.equal(kicad.plated, true); assert.equal(kicad.tools[0].d, 0.3);
  // Altium: format in a comment, leading zeros kept.
  const altium = parseExcellon('M48\n;FILE_FORMAT=4:4\nMETRIC,LZ\n;TYPE=PLATED\nT1F00S00C0.2000\n;TYPE=NON_PLATED\nT2F00S00C3.0000\n%\nT01\nX002365Y00159755\nT02\nX01Y01\nM30\n');
  near(centre(altium), [23.65, 15.9755]);
  assert.deepEqual(altium.tools.map((t) => t.plated), [true, false]); assert.equal(altium.certain, true);
  // Eagle: 3.3 in the unit line, trailing zeros kept.
  const eagle = parseExcellon('M48\nMETRIC,TZ,000.000\nT1C1.016\n%\nT1\nX25679Y9449\nM30\n');
  near(centre(eagle), [25.679, 9.449]);
  // Inch, trailing zeros kept, 2.4, repeat, modal axis.
  const inch = parseExcellon('M48\nINCH,TZ\nT1C0.04\n%\nT1\nX010000Y020000\nX015000\nR3X001000\nM30\n');
  assert.equal(inch.count, 5); near(centre(inch, 1), [38.1, 50.8]); near(centre(inch, 4), [38.1 + 3 * 2.54, 50.8]);
  // Slots: G85 and routing, with an arc.
  const slots = parseExcellon('M48\nMETRIC\nT1C1.0\n%\nT1\nX1.0Y1.0G85X4.0Y1.0\nG00X10.0Y0.0\nM15\nG01X10.0Y5.0\nG03X0.0Y5.0A5.0\nM16\nG05\nX20.0Y20.0\nM30\n');
  assert.deepEqual([slots.tools[0].holes, slots.tools[0].slots], [1, 2]);
  near([...slots.nums.slice(0, 4)], [0.5, 0.5, 4.5, 1.5]);
  near([...slots.nums.slice(5, 9)], [-0.5, -0.5, 10.5, 10.5]);
  // Allegro keeps its tools in comments, in mils.
  const allegro = parseExcellon(';T01 Holesize 1. = 12.000000 Tolerance = +0.0/-0.0 PLATED MILS Quantity = 2\n%\nG90\nT01\nX004450Y000200\nX009874Y002026\nM30\n');
  near([allegro.tools[0].d], [0.3048]); near(centre(allegro), [11.303, 0.508]);
  assert.equal(looksLikeExcellon('T1\nhello'), false);
  assert.throws(() => parseExcellon('nothing here'), /drill file/);
});

test('excellon: an unstated format is settled by the board', async () => {
  const { parseExcellonFor } = await import(`${V}excellon-parse.js`);
  // 2.5 inch with leading zeros dropped, read as 2.4 by default.
  const text = 'M48\nINCH\nT1C0.02\n%\nT1\nX0100000Y0100000\nX0300000Y0200000\nM30\n';
  const l = parseExcellonFor(text, [20, 20, 80, 55]);
  near([...l.bounds], [25.4 - 0.254, 25.4 - 0.254, 76.2 + 0.254, 50.8 + 0.254]);
  assert.match(l.warnings.join(), /matched to the board/);
});

test('board: names, order, size and nets from a KiCad package', async () => {
  const { loadBoard } = await import(`${V}gerber-board.js`);
  const { hitTest, INTS, I } = await import(`${V}pcb-geom.js`);
  const b = loadBoard(read(FAB));
  assert.deepEqual(b.layers.map((l) => l.label), ['Board outline', 'Non-plated holes', 'Plated holes', 'Top silkscreen', 'Top solder mask', 'Top copper', 'Bottom copper', 'Bottom solder mask']);
  near(b.size, [30, 20], 'size', 1e-2);
  assert.equal(b.guessed, false);
  assert.deepEqual([b.copper, b.holes, b.slots], [2, 6, 1]);
  const top = b.layers[5], k = hitTest(top, 20, -92);
  assert.equal(top.strings[top.ints[k * INTS + I.NET]], 'LED_A');
  assert.equal(top.strings[top.ints[k * INTS + I.REF]], 'D1 pin 2');
  const bottom = b.layers[6];
  assert.ok(hitTest(bottom, 10, -90) >= 0 && hitTest(bottom, 18.55, -84) < 0, 'the pour keeps clear of the via');
});

test('board: layer names of other tools', async () => {
  const { roleFromName, roleLabel, maybeLayer, groupBoards, boardFiles } = await import(`${V}gerber-board.js`);
  const want = {
    'x.GTL': 'Top copper', 'x.gbs': 'Bottom solder mask', 'x.GKO': 'Board outline', 'x.G3': 'Inner copper 3', 'x.TXT': 'Other layer', 'x.xln': 'Drill holes',
    'chibi-F.Cu.gbr': 'Top copper', 'chibi-B_Silkscreen.gbr': 'Bottom silkscreen', 'chibi-In2_Cu.gbr': 'Inner copper 2', 'chibi-Edge_Cuts.gbr': 'Board outline',
    'copper_top.gbr': 'Top copper', 'soldermask_bottom.gbr': 'Bottom solder mask', 'solderpaste_top.gbr': 'Top solder paste', 'profile.gbr': 'Board outline',
    'MinnowMax_lyr4.art': 'Inner copper 4', 'silk_sec.art': 'Bottom silkscreen', 'SMT.pho': 'Top solder mask', 'EtchLayerBottom.gdo': 'Bottom copper', 'Resist-A.fph': 'Top solder mask',
    'board.cmp': 'Top copper', 'board.sts': 'Bottom solder mask', 'board.plc': 'Top silkscreen', 'Gerber_BoardOutline.GKO': 'Board outline',
  };
  for (const [name, label] of Object.entries(want)) assert.equal(roleLabel(roleFromName(name)), label, name);
  for (const n of ['readme.txt', 'a.pdf', '.DS_Store', '__MACOSX/x.gtl', 'src/main.c', 'board.kicad_pcb', 'x.gbrjob']) assert.equal(maybeLayer(n), false, n);
  const two = ['a_Top.gbr', 'a_Bottom.gbr', 'a_TopMask.gbr', 'a_BoardOutline.gbr', 'b_Top.gbr', 'b_Bottom.gbr', 'b_TopMask.gbr', 'b_BoardOutline.gbr'];
  assert.deepEqual(groupBoards(two).map((g) => g.name), ['a', 'b']);
  assert.equal(groupBoards(['x.gtl', 'x.gbl', 'x.gts', 'x.gko', 'x.drl']).length, 1);
  assert.deepEqual(boardFiles('a_Top.gbr', two.map((name) => ({ name, size: 1 }))).map((f) => f.name), two.slice(0, 4));
});

test('gerber: a cut-out the polygon library fails on does not lose the pad', async () => {
  const { runMacro } = await import(`${V}gerber-parse.js`);
  const { opsBox } = await import(`${V}pcb-geom.js`);
  // Found by random testing: polygon-clipping throws "Unable to complete output ring".
  const ops = runMacro(['21,1,$1x0.3974,1.7577-($2/4),-0.3970,-0.3020,90', '5,1,3,-0.0571,0.0046,1.2491,0',
    '4,0,8,0.8081,0.0000,0.5993,0.5740,0.0000,0.5549,-0.4386,0.5515,-0.5965,0.0000,-0.6921,-0.8204,-0.0000,-0.6839,0.5447,-0.7319,0.8081,0.0000,30'], [1.7046, 1.0763], 1);
  const b = opsBox(ops);
  assert.ok(b[2] - b[0] > 0.5 && b[3] - b[1] > 0.5, String(b));
  // Out of time, the uncut shape is drawn.
  const whole = opsBox(runMacro(['1,1,2,0,0', '1,0,1,0,0'], [], 1, { cutMs: 0 }));
  near([...whole], [-1, -1, 1, 1]);
});

test('gerber: names from the file are only data', async () => {
  const l = await gerber('%TF.__proto__,a*%\n%TO.constructor,x*%\n%TO.N,<b>net</b>*%\nD10*\nX0Y0D03*\n%ADD20toString*%\n');
  assert.equal(l.count, 1); assert.ok(l.strings.includes('<b>net</b>'));
  assert.match(l.warnings.join(), /Unknown aperture shape toString/);
  assert.equal({}.a, undefined);
});

test('board: repeats in many layers share one limit', async () => {
  const { loadBoard } = await import(`${V}gerber-board.js`);
  const bytes = new TextEncoder().encode(`${HEAD}%SRX100Y100I1J1*%\nD10*\n${'X0Y0D03*\n'.repeat(20)}%SR*%\nM02*\n`);
  const b = loadBoard(Array.from({ length: 10 }, (_, i) => ({ name: `x-In${i + 1}_Cu.gbr`, bytes })), { limits: { pool: { ops: 1e6, objects: 5e4, cutMs: 1e3 } } });
  assert.ok(b.layers.reduce((n, l) => n + l.count, 0) <= 5e4);
  assert.ok(b.layers.some((l) => l.truncated));
});

test('excellon: a header without holes is an empty layer; routing without M15', async () => {
  const { loadBoard } = await import(`${V}gerber-board.js`);
  const { parseExcellon } = await import(`${V}excellon-parse.js`);
  // What KiCad writes for a board without non-plated holes.
  const text = 'M48\n; #@! TF.FileFunction,NonPlated,1,2,NPTH\nFMAT,2\nINCH\n%\nG90\nG05\nM30\n';
  const b = loadBoard([{ name: 'x-NPTH.drl', bytes: new TextEncoder().encode(text) }]);
  assert.equal(b.skipped.length, 0);
  assert.deepEqual([b.layers[0].label, b.layers[0].count, b.holes], ['Non-plated holes', 0, 0]);
  const slot = parseExcellon('M48\nMETRIC\nT1C1.0\n%\nT1\nG00X1.0Y1.0\nG01X4.0Y1.0\nG05\nM30\n');
  assert.equal(slot.tools[0].slots, 1); near([...slot.bounds], [0.5, 0.5, 4.5, 1.5]);
});

test('board: grouping when only some file names are of a known kind', async () => {
  const { boardFiles, groupBoards, roleFromName, roleLabel } = await import(`${V}gerber-board.js`);
  const board = (n) => [`${n}-F_Mask.gts`, `${n}-B_Mask.gbs`, `${n}-Edge_Cuts.gm1`, `${n}-Top_layer.gtl`, `${n}-GND_layer.g2`, `${n}-Bottom_layer.gbl`, `${n}.drl`];
  const all = [...board('kit-dev-2_1'), ...board('kit-dev')];
  for (const n of all) assert.equal(boardFiles(n, all.map((name) => ({ name }))).length, 7, n);
  assert.deepEqual(groupBoards(all).map((g) => [g.name, g.files.length]), [['kit-dev-2_1', 7], ['kit-dev', 7]]);
  const want = { 'b.topmask.gbr': 'Top solder mask', 'rev_f_bottom_copper.gbr': 'Bottom copper', 'PWR03.art': 'Inner copper 3', 'x-VCC_plane.gbr': 'Inner copper', 'SPB.art': 'Bottom solder paste', 'x.GTA': 'Top assembly', 'x-F_Courtyard.gbr': 'Top courtyard' };
  for (const [name, label] of Object.entries(want)) assert.equal(roleLabel(roleFromName(name)), label, name);
});

test('board: a drawing frame on the outline layer is not the board', async () => {
  const { loadBoard } = await import(`${V}gerber-board.js`);
  const box = (x0, y0, x1, y1) => `X${x0}0000Y${y0}0000D02*\nX${x1}0000D01*\nY${y1}0000D01*\nX${x0}0000D01*\nY${y0}0000D01*\n`;
  const enc = (name, t) => ({ name, bytes: new TextEncoder().encode(t) });
  let pads = 'D10*\n';
  for (let i = 2; i < 18; i++) pads += `X${i}0000Y50000D03*\n`;
  const b = loadBoard([enc('x.gm1', `${HEAD}D10*\n${box(0, 0, 20, 10)}${box(-40, -40, 80, 60)}M02*\n`), enc('x.gtl', `${HEAD}${pads}M02*\n`)]);
  near(b.size, [20, 10]);
});

test('zip: listing, unpacking and limits', async () => {
  const { listZip, readEntry, isZip } = await import(`${V}zip-read.js`);
  const bytes = new Uint8Array(fs.readFileSync(path.join(FAB, '..', 'blinky-fab.zip')));
  assert.ok(isZip(bytes));
  const { entries, more } = listZip(bytes);
  assert.equal(entries.length, 8); assert.equal(more, 0);
  const f = entries.find((e) => e.name === 'blinky-F_Cu.gbr');
  assert.equal(f.date, '2024-08-01 12:00');
  assert.deepEqual(Buffer.from(await readEntry(bytes, f, 1e6)), fs.readFileSync(path.join(FAB, f.name)));
  // The limit is on what comes out, whatever the header claims.
  await assert.rejects(readEntry(bytes, { ...f, size: 5 }, 100), /unpacks to more/);
  await assert.rejects(readEntry(bytes, { ...f, encrypted: true }, 1e6), /encrypted/);
  await assert.rejects(readEntry(bytes, { ...f, method: 99 }, 1e6), /compression/);
  assert.throws(() => listZip(bytes.slice(0, 900)), /damaged/);
  // Data in front of the zip (a self-extracting stub) shifts every offset.
  const sfx = new Uint8Array(bytes.length + 777); sfx.set(bytes, 777);
  const moved = listZip(sfx).entries;
  assert.deepEqual(moved.map((e) => e.name), entries.map((e) => e.name));
  assert.equal((await readEntry(sfx, moved[0], 1e6)).length, entries[0].size);
  for (let i = 0; i < 200; i++) { // flipped bytes
    const bad = bytes.slice(); bad[(i * 7919) % bad.length] ^= 0xff; bad[bad.length - 1 - (i % 60)] ^= 1 << (i % 8);
    try { for (const e of listZip(bad).entries) await readEntry(bad, e, 1e6).catch((x) => assert.match(x.constructor.name, /ZipError/)); } catch (x) { assert.match(x.constructor.name, /ZipError/, x.stack); }
  }
});
