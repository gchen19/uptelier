'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const load = () => import('../public/viewers/dxf-parse.js');
const tags = (...t) => Buffer.from(t.join('\n') + '\n');
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`);
const nearAll = (a, b, tol) => a.forEach((v, i) => near(v, b[i], tol));
// A drawing with just these entities (and blocks).
const dxf = (ents, { blocks = [], tables = [], header = [] } = {}) => tags(0, 'SECTION', 2, 'HEADER', ...header, 0, 'ENDSEC', 0, 'SECTION', 2, 'TABLES', ...tables, 0, 'ENDSEC', 0, 'SECTION', 2, 'BLOCKS', ...blocks, 0, 'ENDSEC', 0, 'SECTION', 2, 'ENTITIES', ...ents, 0, 'ENDSEC', 0, 'EOF');
const box = (s) => Object.values(s.bounds).reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);

test('the fixture (ezdxf): units, layers, blocks, dimensions, hatches, a sheet', async () => {
  const { parseDxf, SNAP } = await load();
  const d = parseDxf(fs.readFileSync(path.join(__dirname, '../e2e/fixtures/viewers/plate.dxf')));
  assert.strictEqual(d.unit, 'mm');
  assert.deepStrictEqual(d.missing, {});
  const layer = Object.fromEntries(d.layers.map((l) => [l.name, l]));
  assert.strictEqual(layer.OFFLAYER.on, false);
  assert.strictEqual(layer.HOLES.color, 0xff0000);
  assert.strictEqual(layer.TITLE.color, 0x2f9e44);
  assert.strictEqual(layer.OUTLINE.color, -1);
  const [model, sheet] = d.spaces;
  nearAll(model.bounds.OFFLAYER, [0, 0, 100, 60]);
  nearAll(model.bounds.HOLES, [8, 8, 92, 52]); // a 2 x 2 array of a block
  assert.strictEqual(model.hatches.length, 1);
  assert.strictEqual(model.hatches[0].lines.length, 1);
  const words = model.texts.flatMap((t) => t.lines);
  assert.ok(words.includes('PLATE 6061-T6  Ø8 THRU'));
  assert.ok(words.includes('Ø24') && words.includes('100') && words.includes('60'));
  assert.ok(words.includes('CHAMFER 1x45'));
  assert.ok(words.some((w) => /TOLERANCE ±0\.1/.test(w)));
  assert.strictEqual(sheet.name, 'Layout1');
  assert.strictEqual(sheet.views.length, 1);
  near(sheet.views[0].vh, 100);
  // Two holes scaled inside a block inside a block: one stays round.
  const r = [...model.snaps.at].filter((_, i) => i % SNAP === 2 && model.snaps.meta[((i - 2) / SNAP) * 2] === 2);
  assert.ok(r.includes(2) && r.includes(4) && r.includes(12));
});

test('bulges, reversed bulges and closed polylines', async () => {
  const { parseDxf } = await load();
  // A half circle of radius 5 below the x axis, then back in a straight line.
  const d = parseDxf(dxf([0, 'LWPOLYLINE', 8, 'A', 90, 2, 70, 1, 10, 0, 20, 0, 42, 1, 10, 10, 20, 0, 42, 0]));
  nearAll(box(d.spaces[0]), [0, -5, 10, 0], 1e-3);
  const up = parseDxf(dxf([0, 'LWPOLYLINE', 8, 'A', 90, 2, 70, 0, 10, 0, 20, 0, 42, -1, 10, 10, 20, 0]));
  nearAll(box(up.spaces[0]), [0, 0, 10, 5], 1e-3);
});

test('a mirrored coordinate system (extrusion -Z) negates x', async () => {
  const { parseDxf } = await load();
  const d = parseDxf(dxf([0, 'ARC', 8, 'A', 10, -30, 20, 0, 40, 5, 50, 0, 51, 90, 210, 0, 220, 0, 230, -1]));
  nearAll(box(d.spaces[0]), [25, 0, 30, 5], 1e-6);
});

test('inserts: base point, rotation, mirrored scale, colour and layer by block', async () => {
  const { parseDxf } = await load();
  const d = parseDxf(dxf(
    [0, 'INSERT', 8, 'PARTS', 62, 3, 2, 'B', 10, 100, 20, 100, 41, -2, 42, 2, 50, 90],
    { blocks: [0, 'BLOCK', 2, 'B', 10, 1, 20, 0, 0, 'LINE', 8, '0', 62, 0, 10, 1, 20, 0, 11, 4, 21, 0, 0, 'ENDBLK'] },
  ));
  nearAll(box(d.spaces[0]), [100, 94, 100, 100]);
  assert.strictEqual(d.spaces[0].batches[0].color, 0x00ff00);
  assert.deepStrictEqual(d.layers.map((l) => l.name), ['PARTS']);
});

test('blocks that contain themselves or explode are cut off, not followed', async () => {
  const { parseDxf } = await load();
  const loop = parseDxf(dxf([0, 'INSERT', 8, '0', 2, 'A'], { blocks: [0, 'BLOCK', 2, 'A', 0, 'LINE', 10, 0, 20, 0, 11, 1, 21, 1, 0, 'INSERT', 2, 'A', 0, 'ENDBLK'] }));
  assert.strictEqual(loop.prims, 1);
  const blocks = [];
  for (let i = 0; i < 8; i++) blocks.push(0, 'BLOCK', 2, `B${i}`, 0, 'INSERT', 2, `B${i + 1}`, 70, 100, 71, 100, 44, 1, 45, 1, 0, 'ENDBLK');
  blocks.push(0, 'BLOCK', 2, 'B8', 0, 'LINE', 10, 0, 20, 0, 11, 1, 21, 1, 0, 'ENDBLK');
  const bomb = parseDxf(dxf([0, 'INSERT', 8, '0', 2, 'B0'], { blocks }), { maxPrims: 5000 });
  assert.strictEqual(bomb.truncated, true);
});

test('splines run through the shape their control points give', async () => {
  const { splinePoints } = await load();
  const bez = splinePoints(2, [0, 0, 0, 1, 1, 1], [[0, 0], [1, 2], [2, 0]], [], [], false);
  nearAll(bez[0], [0, 0]); nearAll(bez[bez.length - 1], [2, 0]);
  const mid = bez[bez.length >> 1]; near(mid[0], 1); near(mid[1], 1);
  // A rational quarter circle.
  const q = splinePoints(2, [0, 0, 0, 1, 1, 1], [[1, 0], [1, 1], [0, 1]], [1, Math.SQRT1_2, 1], [], false);
  for (const p of q) near(Math.hypot(...p), 1, 1e-9);
  const fit = splinePoints(3, [], [], [], [[0, 0], [1, 1], [2, 0]], false);
  assert.ok(fit.some((p) => p[0] === 1 && p[1] === 1));
});

test('linetypes become canvas dashes that start with the pen down', async () => {
  const { dashes } = await load();
  assert.deepStrictEqual(dashes([12, -3, 3, -3], 2), [24, 6, 6, 6]);
  const dot = dashes([0, -5]);
  assert.strictEqual(dot.length, 2); assert.ok(dot[0] > 0 && dot[0] < 0.2);
  assert.deepStrictEqual(dashes([]), []);
});

test('text codes', async () => {
  const { plain, mtextLines } = await load();
  assert.strictEqual(plain('%%c10 %%p0.1 45%%d %%uX%%u 100%%%'), 'Ø10 ±0.1 45° X 100%');
  assert.deepStrictEqual(mtextLines('{\\fArial|b1;Bold} a\\Pb \\H2.5x;c\\~d \\S1/2; \\\\ \\C1;red \\U+00B5m'), ['Bold a', 'b c\u00a0d  1/2 \\ red µm']);
  assert.deepStrictEqual(mtextLines('<img src=x onerror=alert(1)>'), ['<img src=x onerror=alert(1)>']);
});

test('R12: codepages, CRLF, VERTEX lists; binary DXF', async () => {
  const { parseDxf } = await load();
  const r12 = Buffer.concat([dxf([0, 'TEXT', 8, 'T', 10, 0, 20, 0, 40, 2, 1, '@@', 0, 'POLYLINE', 8, 'P', 66, 1, 70, 1, 0, 'VERTEX', 8, 'P', 10, 0, 20, 0, 0, 'VERTEX', 8, 'P', 10, 5, 20, 0, 0, 'VERTEX', 8, 'P', 10, 5, 20, 7, 0, 'SEQEND'], { header: [9, '$ACADVER', 1, 'AC1009', 9, '$DWGCODEPAGE', 3, 'ANSI_1252', 9, '$INSUNITS', 70, 1] })]);
  const crlf = Buffer.from(r12.toString('latin1').replace('@@', 'caf\xe9').replace(/\n/g, '\r\n'), 'latin1');
  const d = parseDxf(crlf);
  assert.strictEqual(d.unit, 'in');
  assert.deepStrictEqual(d.spaces[0].texts[0].lines, ['café']);
  nearAll(d.spaces[0].bounds.P, [0, 0, 5, 7]);

  // The same few tags in the binary form.
  const parts = [Buffer.from('AutoCAD Binary DXF\r\n\x1a\0', 'latin1')];
  const tag = (c, v) => { const h = Buffer.alloc(2); h.writeInt16LE(c); parts.push(h); if (typeof v === 'string') parts.push(Buffer.from(v + '\0')); else { const b = Buffer.alloc(8); b.writeDoubleLE(v); parts.push(b); } };
  for (const [c, v] of [[0, 'SECTION'], [2, 'ENTITIES'], [0, 'LINE'], [8, 'L'], [10, 1], [20, 2], [11, 3], [21, 4], [0, 'ENDSEC'], [0, 'EOF']]) tag(c, v);
  nearAll(parseDxf(Buffer.concat(parts)).spaces[0].bounds.L, [1, 2, 3, 4]);
});

test('hatch boundaries: clockwise arcs, holes, pattern lines', async () => {
  const { parseDxf } = await load();
  const d = parseDxf(dxf([0, 'HATCH', 8, 'H', 70, 0, 91, 1, 92, 1, 93, 2, 72, 2, 10, 0, 20, 0, 40, 5, 50, 180, 51, 360, 73, 0, 72, 1, 10, 5, 20, 0, 11, -5, 21, 0, 97, 0, 75, 1, 76, 1, 52, 0, 41, 1, 77, 0, 78, 1, 53, 45, 43, 0, 44, 0, 45, -1, 46, 1, 79, 2, 49, 2, 49, -1, 98, 0]));
  const h = d.spaces[0].hatches[0];
  nearAll(h.box, [-5, 0, 5, 5], 1e-6); // clockwise from 180 to 360 goes over the top
  assert.deepStrictEqual(h.lines[0].dash, [2, -1]);
});

test('unsupported entities are counted, bad files say what they are', async () => {
  const { parseDxf } = await load();
  assert.deepStrictEqual(parseDxf(dxf([0, '3DSOLID', 8, '0', 0, '3DSOLID', 8, '0', 0, 'LINE', 10, 0, 20, 0, 11, 1, 21, 1])).missing, { '3DSOLID': 2 });
  assert.throws(() => parseDxf(Buffer.from('AC1027\0\0')), /DWG/);
  assert.throws(() => parseDxf(Buffer.from('hello world')), /not a DXF/);
  assert.throws(() => parseDxf(tags(0, 'SECTION', 'x', 'y')), /damaged/);
  assert.throws(() => parseDxf(tags(0, 'SECTION', 2, 'HEADER', 0, 'ENDSEC', 0, 'EOF')), /no drawing/);
  // Cut off in the middle: what is there is drawn.
  const whole = dxf([0, 'LINE', 8, 'L', 10, 0, 20, 0, 11, 1, 21, 1, 0, 'LINE', 8, 'L', 10]);
  assert.ok(parseDxf(whole.subarray(0, whole.length - 26)).prims >= 1);
});

test('hatch patterns that start with a gap, and dots', async () => {
  const { hatchDash } = await load();
  // HONEY: "60, 0,0, .1875,.108, -.25,.125": a gap of 0.25, then a dash.
  assert.deepStrictEqual(hatchDash([-0.25, 0.125]), { dash: [0.125, 0.25], lead: 0.25 });
  assert.deepStrictEqual(hatchDash([2, 1, -1]), { dash: [3, 1], lead: 0 });
  assert.deepStrictEqual(hatchDash([0, -1.5], 0.5), { dash: [0.5, 1], lead: 0 }); // same period
  assert.deepStrictEqual(hatchDash([]).dash, []);
});

test('hostile numbers end: angles, counts, degrees, arrays, texts', async () => {
  const { parseDxf } = await load();
  const line = [0, 'LINE', 8, 'A', 10, 0, 20, 0, 11, 9, 21, 9];
  // Its own time, not the clock's: other tests run at the same moment.
  const ok = (ents, opt) => { const t = process.cpuUsage(), d = parseDxf(dxf([...line, ...ents], opt)); assert.ok(process.cpuUsage(t).user < 3e6, 'took too long'); assert.ok(d.prims >= 1); return d; };
  ok([0, 'ARC', 8, 'A', 10, 0, 20, 0, 40, 5, 50, 1e17, 51, 0]);
  ok([0, 'ELLIPSE', 8, 'A', 10, 0, 20, 0, 11, 5, 21, 0, 40, 0.5, 41, 1e300, 42, 0]);
  ok([0, 'HATCH', 8, 'A', 70, 1, 91, 1, 92, 1, 93, 1, 72, 4, 94, 3, 73, 0, 74, 0, 95, 2e9, 96, 2e9]);
  ok([0, 'POLYLINE', 8, 'A', 70, 16, 71, 1e9, 72, 1e9, 0, 'VERTEX', 10, 1, 20, 1, 0, 'SEQEND']);
  ok([0, 'SPLINE', 8, 'A', 71, 900, ...Array.from({ length: 4000 }, (_, i) => [40, i]).flat(), ...Array.from({ length: 2000 }, (_, i) => [10, i, 20, i % 5]).flat()]);
  const far = ok([0, 'LINE', 8, 'A', 10, -1e300, 20, 0, 11, 1e300, 21, 1]);
  nearAll(box(far.spaces[0]), [0, 0, 9, 9]);
  // An array of a long polyline, and one of texts: few bytes, billions of numbers.
  const poly = [0, 'BLOCK', 2, 'B', 0, 'LWPOLYLINE', 8, 'A', ...Array.from({ length: 5000 }, (_, i) => [10, i, 20, i % 9]).flat(), 0, 'TEXT', 8, 'A', 40, 1, 1, 'x', 0, 'ENDBLK'];
  const d = ok([0, 'INSERT', 8, 'A', 2, 'B', 70, 500, 71, 500, 44, 1, 45, 1], { blocks: poly });
  assert.strictEqual(d.truncated, true);
});

test('names like __proto__ are only names', async () => {
  const { parseDxf } = await load();
  const d = parseDxf(dxf([0, '__proto__', 8, '0', 0, 'LINE', 8, '__proto__', 10, 0, 20, 0, 11, 1, 21, 1], { header: [9, '__proto__', 2, 'polluted', 70, 4] }));
  assert.strictEqual({}[2], undefined);
  assert.deepStrictEqual(d.layers.map((l) => l.name), ['__proto__']);
  assert.deepStrictEqual(Object.keys(d.missing), ['__proto__']);
});

test('snaps know which part of the circle an arc is; a file cut short says so', async () => {
  const { parseDxf, SNAP } = await load();
  const whole = dxf([0, 'ARC', 8, 'A', 10, 0, 20, 0, 40, 5, 50, 90, 51, 180]);
  const d = parseDxf(whole);
  const at = d.spaces[0].snaps.at;
  assert.strictEqual(at[2], 5);
  near(at[3], Math.PI / 2); near(at[4], Math.PI / 2);
  // Seen from below (mirrored), the same arc covers the other side.
  const m = parseDxf(dxf([0, 'ARC', 8, 'A', 10, 0, 20, 0, 40, 5, 50, 90, 51, 180, 230, -1])).spaces[0].snaps.at;
  near(((m[3] % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI), 0); near(m[4], Math.PI / 2);
  assert.strictEqual(at.length % SNAP, 0);
  assert.strictEqual(d.cut, false);
  assert.strictEqual(parseDxf(whole.subarray(0, whole.length - 8)).cut, true);
});

test('a turned viewport with a target looks where ezdxf says it does', async () => {
  const { parseDxf } = await load();
  const vp = (id, ...t) => [0, 'VIEWPORT', 67, 1, 8, '0', 69, id, 68, id, ...t];
  const d = parseDxf(dxf([0, 'LINE', 8, '0', 10, 0, 20, 0, 11, 9, 21, 9, ...vp(1), ...vp(2, 10, 225, 20, 100, 40, 90, 41, 90, 45, 60, 12, 160, 22, 20, 17, 5, 27, 7, 51, 30)]));
  const v = d.spaces[1].views[0];
  // Viewport.get_transformation_matrix() maps this point to the centre (225, 100).
  near(v.vx, 5 + 160 * Math.cos(Math.PI / 6) + 20 * Math.sin(Math.PI / 6));
  near(v.vy, 7 + 20 * Math.cos(Math.PI / 6) - 160 * Math.sin(Math.PI / 6));
});
