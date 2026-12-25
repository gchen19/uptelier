const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const V = '../public/viewers/';
const fx = (n) => fs.readFileSync(path.join(__dirname, '../e2e/fixtures/viewers', n), 'utf8');

// Per rule: errors, and the box around all of them placed in the top cell.
async function sums(rep) {
  const { placeCells } = await import(V + 'lyrdb-parse.js');
  const at = placeCells(rep, rep.top), out = {};
  for (let i = 0; i < rep.kept; i++) {
    const q = (out[rep.cats[rep.cat[i]].name] ||= [0, [Infinity, Infinity, -Infinity, -Infinity]]), m = at[rep.cell[i]];
    q[0]++;
    for (let r = i ? rep.rings[i - 1] : 0; r < rep.rings[i]; r++) {
      if (rep.kinds[r] === 4) continue; // a label has no size
      for (let k = r ? rep.ends[r - 1] : 0; k < rep.ends[r]; k++) {
        const a = rep.pts[k * 2], b = rep.pts[k * 2 + 1], x = m[0] * a + m[2] * b + m[4], y = m[1] * a + m[3] * b + m[5];
        q[1] = [Math.min(q[1][0], x), Math.min(q[1][1], y), Math.max(q[1][2], x), Math.max(q[1][3], y)];
      }
    }
  }
  for (const q of Object.values(out)) q[1] = q[1][0] === Infinity ? null : q[1].map((v) => Math.round(v * 1000) / 1000);
  return out;
}

test('a check by KLayout: the errors, their rules and places are the ones KLayout reads', async () => {
  const { parseLyrdb } = await import(V + 'lyrdb-parse.js');
  const rep = parseLyrdb(fx('chip-drc.lyrdb'));
  assert.deepStrictEqual([rep.description, rep.top, rep.total, rep.kept], ['Sample rules', 'TOP', 157, 157]);
  assert.strictEqual(rep.cats.length, 8);
  assert.strictEqual(rep.cats[2].description, 'Poly less than 0.3 µm inside <diffusion>');
  assert.deepStrictEqual(rep.cats.filter((c) => !c.n).map((c) => c.name), ['M1.L.1', 'M1.H', 'M1.W.2']);
  // From klayout.rdb, each item's shapes transformed by its cell's reference.
  assert.deepStrictEqual(await sums(rep), {
    'M1.W.1': [5, [-0.15, -0.15, 9.75, 14.55]], 'M1.S.1': [132, [0.1, 0.15, 12.6, 9.9]], 'PO.E.1': [16, [0.276, 0, 9.324, 14.4]],
    'M1.PO': [2, [0.5, 0.3, 13.4, 2.4]], TXT: [2, null],
  });
});

test('every kind of value, nested rules, tags, a turned and mirrored cell', async () => {
  const { parseLyrdb, RING } = await import(V + 'lyrdb-parse.js');
  const rep = parseLyrdb(fx('report-forms.lyrdb'));
  assert.strictEqual(rep.original, '/work/run 1/other.gds');
  assert.deepStrictEqual(rep.cats.map((c) => [c.name, c.n, c.waived]), [['metal.1', 0, 0], ["metal.1 › width's & <x>", 1, 0], ['plain', 2, 1]]);
  assert.deepStrictEqual([...rep.kinds.slice(0, rep.rings[0])], [RING.polygon, RING.hole, RING.polygon, RING.edge, RING.pair, RING.pair, RING.polygon, RING.point, RING.polygon]);
  assert.deepStrictEqual(rep.words[0], ["it's; (a)|b", 'a string; with (x)', '0.125', '1e-07', 'my tag: note']);
  assert.deepStrictEqual(rep.waived, { 1: true });
  assert.deepStrictEqual(rep.cells.map((c) => [c.name, c.layoutName]), [['TOP', 'TOP'], ['INV:1', 'INV']]);
  assert.deepStrictEqual(await sums(rep), { "metal.1 › width's & <x>": [1, [-0.1, -0.25, 5, 5]], plain: [2, [3, -3.299, 5.049, -1.25]] });
});

test('cells: a place through several parents, one that is not there, one that contains itself', async () => {
  const { placeCells, parseTrans } = await import(V + 'lyrdb-parse.js');
  const cell = (name, parent, t) => ({ name, layoutName: name.replace(/:.*/, ''), refs: parent ? [{ parent, m: parseTrans(t) }] : [] });
  const rep = { cells: [cell('TOP'), cell('A', 'TOP', 'r90 *1 10,0'), cell('B:1', 'A', 'm0 *2 1,2'), cell('LOOP', 'LOOP', 'r0 1,1'), cell('LOST')] };
  const [top, a, b, loop, lost] = placeCells(rep, 'TOP');
  assert.deepStrictEqual([top, a, loop, lost], [[1, 0, 0, 1, 0, 0], [0, 1, -1, 0, 10, 0], null, null]);
  assert.deepStrictEqual(b.map((v) => v || 0), [0, 2, 2, 0, 8, 1]); // (1,2) turned by 90° and moved
  assert.deepStrictEqual(placeCells(rep, 'B').map(Boolean), [false, false, true, false, false], 'only what is in the cell on screen');
  assert.strictEqual(parseTrans('sideways'), null);
});

test('cut off, damaged, hostile and huge reports', async () => {
  const { parseLyrdb } = await import(V + 'lyrdb-parse.js');
  const s = fx('chip-drc.lyrdb');
  assert.throws(() => parseLyrdb('<lyp></lyp>'), /not a KLayout report/);
  for (let i = 60; i < s.length; i += 997) { const r = parseLyrdb(s.slice(0, i)); assert.ok(r.kept <= 157 && r.rings.length === r.kept); }
  const item = (cat, v, n = 1) => `<item><tags/><category>${cat}</category><cell>TOP</cell><multiplicity>${n}</multiplicity><values>${v.map((x) => `<value>${x}</value>`).join('')}</values></item>`;
  const wrap = (x) => `<report-database><categories/><cells/><items>${x}</items></report-database>`;
  const r = parseLyrdb(wrap(item('__proto__', ['polygon: (', 'edge: (1,2)', 'box: ()', 'edge-pair: (0,0;1e999,1)|(1,1;0,1)', 'path: ()', 'path: (0,0;1,0)', 'label: ()', '[x', '']) + item("'a.b'.c", ['box: (0,0;1,1)'], 40)));
  assert.deepStrictEqual(r.cats.map((c) => [c.path, c.n]), [[['__proto__'], 1], [['a.b', 'c'], 40]]);
  assert.strictEqual(r.total, 41);
  assert.ok(r.pts.every(Number.isFinite));
  const t = Date.now(), many = parseLyrdb(wrap(item("'R.1'", ['edge-pair: (0,0;0,5)|(0.1,5;0.1,0)']).repeat(60000) + item('R.2', ['box: (0,0;1,1)'])));
  assert.deepStrictEqual([many.total, many.kept, many.cats.map((c) => c.n)], [60001, 20001, [60000, 1]], 'one rule must not crowd out the next');
  assert.ok(Date.now() - t < 5000);
});

test('what was measured between two edges', async () => {
  const { pairGap } = await import(V + 'lyrdb-parse.js');
  assert.strictEqual(pairGap([0, 0, 0, 5, 3, 5, 3, 0]), 3);
  assert.strictEqual(pairGap([0, 0, 1, 0, 4, 4, 5, 4]), 5);
  assert.strictEqual(pairGap([0, 0, 2, 2, 0, 2, 2, 0]), 0);
});

test('which layout a report is about, and which reports a layout has', async () => {
  const { pickLayout, pickReports } = await import(V + 'layout-errors.js');
  const L = (...n) => n.map((name, i) => ({ name, mtime: i }));
  assert.strictEqual(pickLayout(L('a.gds', 'Chip.GDS'), 'x.lyrdb', 'C:\\run\\chip.gds'), 'Chip.GDS');
  assert.strictEqual(pickLayout(L('chip.gds', 'chip_fill.gds'), 'chip_fill_drc.lyrdb'), 'chip_fill.gds');
  assert.strictEqual(pickLayout(L('chip.gds', 'other.oas'), 'drc-chip.lyrdb'), 'chip.gds');
  assert.strictEqual(pickLayout(L('chip.gds', 'other.oas'), 'chip2.lyrdb'), '', 'chip2 is not chip');
  assert.strictEqual(pickLayout(L('only.gds', 'cells.lef'), 'main.drc.lyrdb'), 'only.gds');
  assert.strictEqual(pickLayout(L('cells.lef'), 'cells.lyrdb'), '');
  const all = L('chip.gds', 'chip.oas', 'top.gds', 'chip_drc.lyrdb', 'top.lyrdb', 'chip-lvs.lyrdb', 'x.lyrdb');
  assert.deepStrictEqual(pickReports(all, 'chip.oas'), ['chip-lvs.lyrdb', 'chip_drc.lyrdb']);
  assert.deepStrictEqual(pickReports(all, 'top.gds'), ['top.lyrdb']);
});
