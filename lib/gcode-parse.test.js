'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const load = () => import('../public/viewers/gcode-parse.js');
const fixture = (f) => fs.readFileSync(path.join(__dirname, '../e2e/fixtures/viewers', f));
const near = (a, b, tol = 1e-3) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`);
const run = async (s) => (await load()).parseGcode(Buffer.from(s));
const end = (r) => [...r.positions.slice(-3)];

test('a milled part: arcs by centre and radius, drilling, tools, extents', async () => {
  const { parseGcode, KIND } = await load();
  const r = parseGcode(fixture('pocket.nc'));
  assert.strictEqual(r.print, false);
  assert.strictEqual(r.stats.arcs, 9);
  assert.strictEqual(r.stats.holes, 4);
  assert.deepStrictEqual(r.stats.tools, [1, 2]);
  assert.deepStrictEqual(r.stats.feeds, [200, 800]);
  assert.deepStrictEqual(r.stats.skipped, { variables: 0, subprograms: 0, splines: 0, badArcs: 0, compensation: false });
  assert.ok(r.kinds.includes(KIND.plunge) && r.kinds.includes(KIND.rapid) && r.kinds.includes(KIND.cut));
  near(r.stats.max[0], 70); near(r.stats.max[1], 50);
});

test('a print: layers from the slicer, features by type', async () => {
  const { parseGcode, KIND } = await load();
  const r = parseGcode(fixture('print.gcode'));
  assert.strictEqual(r.print, true);
  assert.strictEqual(r.layers.length, 5);
  near(r.layers[4].z, 1);
  assert.strictEqual(r.stats.slicerTime, 42);
  for (const k of ['outer', 'inner', 'skin', 'infill']) assert.ok(r.kinds.includes(KIND[k]), k);
});

test('G2 is clockwise, G3 the other way, in each plane; full circles', async () => {
  const quarter = await run('G21 G90\nG0 X0 Y0 Z0\nG1 X10 F100\nG3 X0 Y10 I-10 J0\n');
  near(end(quarter)[1], 10);
  near(quarter.stats.cut, 10 + 5 * Math.PI, 0.02);
  const three = await run('G21 G90\nG0 X0 Y0 Z0\nG1 X10 F100\nG2 X0 Y10 I-10 J0\n');
  near(three.stats.cut, 10 + 15 * Math.PI, 0.05);
  const full = await run('G21 G90\nG0 X10 Y0 Z0\nG1 Z-1 F100\nG2 I-10 J0\n');
  near(full.stats.cut, 1 + 20 * Math.PI, 0.05);
  near(full.stats.min[0], -10, 0.02);
  const major = await run('G21 G90 G0 X0 Y0 Z0\nG2 X10 Y0 R-5.0001 F100\n');
  near(major.stats.cut, 5 * Math.PI, 0.5);
  const xz = await run('G21 G90 G18 G0 X0 Y0 Z0\nG1 X10 F100\nG2 X0 Z10 I-10 K0\n');
  near(end(xz)[2], 10);
});

test('inches, relative moves and comments', async () => {
  const r = await run('(X99 in a comment)\nG20 G91\nG0 X0 Y0 Z0\nG1 X1 F10 ; X50\nG1 X1\nY1\n');
  assert.strictEqual(r.stats.inch, true);
  near(end(r)[0], 50.8); near(end(r)[1], 25.4);
});

test('a very long program is cut off and says so; junk draws nothing', async () => {
  const { parseGcode } = await load();
  const r = parseGcode(Buffer.from('G21 G90\nG0 X0 Y0 Z0\n' + 'G1 X1 F100\nG1 X0\n'.repeat(500)), { maxSegments: 100 });
  assert.strictEqual(r.truncated, true);
  assert.strictEqual(r.kinds.length, 100);
  assert.strictEqual((await run('not a program\n')).kinds.length, 0);
  await assert.rejects(run('G1 X1\n\0\0'), /binary/);
  await assert.rejects(run('GCDE\x01\0\0'), /binary G-code/);
  assert.strictEqual((await run('')).kinds.length, 0);
});

test('a print: filament is what stays in the part, size is the part without its skirt', async () => {
  const r = await run([
    'G28', 'G1 Z5 F5000', 'G90', 'M82', 'G92 E0', 'G1 E-2 F2400', 'G0 X20 Y20 Z0.2', 'G1 E0', ';TYPE:Skirt/Brim', 'G1 X90 E3 F1200',
    ';TYPE:External perimeter', 'G0 X40 Y40', 'G1 X60 E4', 'G1 E2', 'G0 X60 Y50', 'G1 E4', 'G1 X40 E5', 'G1 Y40 E5.5',
  ].join('\n'));
  near(r.stats.filament, 5.5);
  assert.deepStrictEqual(r.stats.min.map((v) => +v.toFixed(3)), [40, 40, 0]);
  assert.deepStrictEqual(r.stats.max.map((v) => +v.toFixed(3)), [60, 50, 0.2]);
  assert.strictEqual(r.kinds[0], 0); // the lift before the print is travel
});

test('numbers no machine could reach are skipped', async () => {
  const r = await run(`G21 G90 G0 X0 Y0 Z0\nG1 X${'9'.repeat(400)} F100\nG1 X10\n`);
  assert.ok([...r.positions, ...r.stats.max].every(Number.isFinite));
  near(end(r)[0], 10);
});

test('the width of a printed line comes from the plastic in it', async () => {
  const { beadWidth } = await import('../public/viewers/gcode-parse.js');
  const layers = [0.3, 0.5, 0.7, 0.9].map((z) => ({ z }));
  // 1 m of 0.45 x 0.2 mm line is 90 mm3, that is 37.418 mm of 1.75 mm filament.
  assert.ok(Math.abs(beadWidth(37.418, 1000, layers) - 0.45) < 1e-3);
  assert.strictEqual(beadWidth(37.4, 1000, []), 0.45);
  assert.strictEqual(beadWidth(0, 0, layers), 0.45);
  assert.strictEqual(beadWidth(1e9, 1000, layers), 0.45);
});
