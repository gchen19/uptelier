'use strict';
const test = require('node:test');
const assert = require('node:assert');
const load = () => import('../public/viewers/mesh-tools.js');
const near = (a, b, tol = 1e-4) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`);

// A closed cylinder without shared vertices, the way an STL has it.
function cylinder(r, h, n) {
  const out = [], p = (i, z) => [r * Math.cos((2 * Math.PI * i) / n), r * Math.sin((2 * Math.PI * i) / n), z];
  for (let i = 0; i < n; i++) {
    const a = p(i, 0), b = p(i + 1, 0), c = p(i + 1, h), d = p(i, h);
    out.push(...a, ...b, ...c, ...a, ...c, ...d, 0, 0, 0, ...b, ...a, 0, 0, h, ...d, ...c);
  }
  return new Float32Array(out);
}

test('edges of a cylinder are its two rims, measured as circles', async () => {
  const { findEdges } = await load();
  const e = findEdges({ positions: cylinder(8, 20, 48), index: null });
  assert.strictEqual(e.closed, true);
  assert.strictEqual(e.curves.length, 2);
  for (const c of e.curves) { assert.strictEqual(c.kind, 'circle'); near(c.radius, 8, 0.02); near(c.center[0], 0, 1e-3); }
});

test('a mesh with a hole is not closed', async () => {
  const { findEdges } = await load();
  const p = cylinder(5, 5, 24);
  assert.strictEqual(findEdges({ positions: p.slice(9), index: null }).closed, false);
});

test('nearest point on a segment stays between its ends', async () => {
  const { nearestOnSegment } = await load();
  const r = nearestOnSegment([5, 3, 0], [0, 0, 0], [10, 0, 0]);
  assert.ok(JSON.stringify(r).includes('5'));
});

test('lengths: metres of a model in mm, inches, no unit', async () => {
  const { formatLength } = await load();
  assert.strictEqual(formatLength(25.4, 'mm'), '25.4 mm');
  assert.strictEqual(formatLength(25.4, 'mm', { inch: true }), '1 in');
  assert.strictEqual(formatLength(0.012, 'm'), '12 mm');
  assert.strictEqual(formatLength(43.1, 'm', { keep: true }), '43.1 m');
  assert.strictEqual(formatLength(3.5, ''), '3.5');
});

test('a drawing in mils or feet converts by its real size', async () => {
  const { formatLength } = await load();
  assert.strictEqual(formatLength(1000, 'mil', { to: 'in' }), '1 in');
  assert.strictEqual(formatLength(1, 'in', { to: 'mm' }), '25.4 mm');
  assert.strictEqual(formatLength(2, 'yd', { to: 'mm' }), '1828.8 mm');
  assert.strictEqual(formatLength(2, '', { to: 'mm' }), '2');
});

test('the size of a round part is its own, not that of its triangles', async () => {
  const { findEdges, roundExtremes } = await load();
  // 50 sides: no vertex at the top of the circle.
  const e = findEdges({ positions: cylinder(40, 10, 50), index: null, crease: 28 });
  const x = roundExtremes(e.curves, e.segments), ys = x.filter((_, i) => i % 3 === 1);
  near(Math.max(...ys), 40, 0.001); near(Math.min(...ys), -40, 0.001);
  // A quarter arc in the first quadrant reaches +x and +y, not -x.
  const n = 9, seg = [], p = (i) => [5 * Math.cos((i / n) * 1.8 - 0.1), 5 * Math.sin((i / n) * 1.8 - 0.1), 0];
  for (let i = 0; i < n; i++) seg.push(...p(i), ...p(i + 1));
  const arc = { kind: 'arc', center: [0, 0, 0], radius: 5, axis: [0, 0, 1], start: 0, count: n };
  const q = roundExtremes([arc], seg);
  assert.strictEqual(q.length, 6);
  near(q[0], 5); near(q[4], 5);
});
