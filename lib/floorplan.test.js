'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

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
