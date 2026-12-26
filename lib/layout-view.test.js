const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const V = '../public/viewers/';
const fx = (n) => fs.readFileSync(path.join(__dirname, '../e2e/fixtures/viewers', n));
const golden = JSON.parse(fx('layout-golden.json'));

// Shapes, area and labels per layer of the whole hierarchy.
async function stats(lay) {
  const { repCount, polyArea } = await import(V + 'layout-geom.js');
  const memo = new Map();
  const of = (ci) => {
    if (memo.has(ci)) return memo.get(ci);
    const o = {}, c = lay.cells[ci];
    memo.set(ci, o);
    const at = (li) => { const l = lay.layers[li], k = `${l.layer}/${l.datatype}`; return (o[k] = o[k] || [0, 0, 0]); };
    for (const l of c.layers) {
      const s = at(l.li);
      for (let i = 0; i < l.rects.length; i += 4) { s[0]++; s[1] += (l.rects[i + 2] - l.rects[i]) * (l.rects[i + 3] - l.rects[i + 1]); }
      let p = 0;
      for (const e of l.ends) { s[0]++; s[1] += polyArea(l.pts.subarray(p * 2, e * 2)); p = e; }
      s[0] += l.wireEnds.length;
    }
    for (const t of c.labels) at(t.li)[2]++;
    for (let i = 0; i < c.refs.length; i += 5) {
      const k = of(c.refs[i]), n = repCount(lay.reps[c.refs[i + 4]]), m = lay.xf[c.refs[i + 3]], d = Math.abs(m[0] * m[3] - m[1] * m[2]);
      for (const q in k) { const s = (o[q] = o[q] || [0, 0, 0]); s[0] += k[q][0] * n; s[1] += k[q][1] * n * d; s[2] += k[q][2] * n; }
    }
    return o;
  };
  return of(lay.tops[0]);
}

async function same(lay, want) {
  assert.strictEqual(lay.cells[lay.tops[0]].name, want.top);
  const got = await stats(lay);
  assert.deepStrictEqual(Object.keys(got).sort(), Object.keys(want.layers).sort());
  for (const [k, w] of Object.entries(want.layers)) {
    assert.strictEqual(got[k][0], w[0], `shapes on ${k}`);
    assert.strictEqual(got[k][2], w[2], `labels on ${k}`);
    assert.ok(Math.abs(got[k][1] - w[1]) <= Math.max(60, w[1] * 4e-2 * (k === '500/0')), `area on ${k}: ${got[k][1]} not ${w[1]}`);
  }
}

test('GDSII: the same shapes, areas and labels as KLayout reads', async () => {
  const { parseGds, isGds } = await import(V + 'layout-gds.js');
  const b = new Uint8Array(fx('chip.gds'));
  assert.ok(isGds(b));
  const lay = parseGds(b);
  await same(lay, golden['chip.gds']);
  assert.ok(Math.abs(lay.um - 0.001) < 1e-9);
});

test('OASIS from gdstk, with compressed blocks and trapezoids', async () => {
  const { parseOasis, isOasis } = await import(V + 'layout-oasis.js');
  const b = new Uint8Array(fx('chip.oas'));
  assert.ok(isOasis(b));
  await same(parseOasis(b), golden['chip.oas']);
});

test('OASIS: every trapezoid, repetition, point list and path form', async () => {
  const { parseOasis } = await import(V + 'layout-oasis.js');
  await same(parseOasis(new Uint8Array(fx('layout-forms.oas'))), golden['layout-forms.oas']);
});

test('a layout cut short is shown as far as it goes, or refused in words', async () => {
  const { parseGds } = await import(V + 'layout-gds.js');
  const { parseOasis } = await import(V + 'layout-oasis.js');
  const g = new Uint8Array(fx('chip.gds')), o = new Uint8Array(fx('chip.oas'));
  for (const [f, b] of [[parseGds, g], [parseOasis, o]]) {
    for (let n = 1; n < b.length; n += 7) {
      try { f(b.slice(0, n)); } catch (e) { assert.ok(!(e instanceof TypeError || e instanceof RangeError), `${f.name} at ${n}: ${e.stack}`); }
    }
  }
});

test('LEF and DEF: cells, pins, wires and vias land where they belong', async () => {
  const { parseLef, parseDef, Lef } = await import(V + 'layout-lefdef.js');
  const text = fx('cells.lef').toString();
  const one = parseLef(text);
  assert.ok(one.cells.some((c) => c.name === 'INV'));
  void Lef;
  const lay = parseDef(fx('chain.def').toString(), [text]);
  const top = lay.cells[lay.tops[0]];
  assert.strictEqual(top.name, 'chain');
  assert.deepStrictEqual([...top.box].map((v) => Math.round(v * lay.um * 1000) / 1000).slice(2), [6, 4.8]);
  const inv = lay.cells.findIndex((c) => c.name === 'INV');
  let n = 0;
  for (let i = 0; i < top.refs.length; i += 5) if (top.refs[i] === inv) n++;
  assert.strictEqual(n, 3);
  const bare = parseDef(fx('chain.def').toString(), []);
  assert.ok(bare.notes.some((s) => /\.lef/.test(s)), 'says that a LEF is missing');
});

test('the renderer paints what lies in the window, and picking finds it', async () => {
  const { parseGds } = await import(V + 'layout-gds.js');
  const R = await import(V + 'layout-raster.js');
  const lay = parseGds(new Uint8Array(fx('chip.gds')));
  const root = lay.tops[0], all = lay.layers.map(() => true);
  // Inside the first inverter's polysilicon (0.5..0.7 × 0.2..2.2 µm).
  const found = R.pick(lay, root, all, 600, 1000, 1);
  const names = found.map((f) => { const l = lay.layers[f.li]; return `${l.layer}/${l.datatype}`; });
  assert.ok(names.includes('5/0'), names.join());
  assert.ok(names.includes('63/0'));
  const p = R.snap(lay, root, all, 505, 205, 30);
  assert.ok(p && Math.abs((p.x === undefined ? p[0] : p.x) - 500) < 1 && Math.abs((p.y === undefined ? p[1] : p.y) - 200) < 1, JSON.stringify(p));
});

test('layer colours tell neighbours apart and keep clear of the background', async () => {
  const S = await import(V + 'layout-style.js');
  const layers = Array.from({ length: 40 }, (_, i) => ({ layer: i + 1, datatype: 0, name: '' }));
  const st = S.layerStyles(layers).styles;
  assert.strictEqual(st.length, 40);
  assert.ok(new Set(st.map((s) => s.color + '/' + s.pattern)).size >= 30);
  for (const bg of ['#111111', '#fafafa']) for (const s of st) assert.ok(S.contrast(S.readable(s.color, bg, 3), bg) >= 2.9);
});

test('KLayout colours: patterns the file brings along, and names with their numbers behind a dash', async () => {
  const S = await import(V + 'layout-style.js'), { bitsOf } = await import(V + 'layout-raster.js');
  const pat = (rows, n) => `<custom-dither-pattern><pattern>${rows.map((x) => `<line>${x}</line>`).join('')}</pattern><order>${n}</order><name>p${n}</name></custom-dither-pattern>`;
  const layer = (name, dither) => `<properties><frame-color>#ff0000</frame-color><fill-color>#ff0000</fill-color><dither-pattern>${dither}</dither-pattern><visible>true</visible><name>${name}</name><source>68/20@1</source></properties>`;
  const l = S.parseLyp(`<?xml version="1.0"?><layer-properties>${layer('met1.drawing - 68/20', 'C0')}${layer('a', 'C1')}${layer('b', 'C2')}${layer('c', 'I1')}${layer('d', 'C7')}${pat(Array(16).fill('.'.repeat(16)), 1)}${pat(Array(16).fill('*'.repeat(16)), 2)}${pat(['*...', '.*..'], 3)}</layer-properties>`);
  assert.deepStrictEqual([l[0].name, l[0].pattern, l[1].pattern, l[3].pattern], ['met1.drawing', S.HOLLOW, 0, S.HOLLOW]);
  assert.deepStrictEqual([...bitsOf(l[2].pattern)], [0x11111111, 0x22222222]);
  assert.ok(typeof l[4].pattern === 'number' && !('own' in l[4]), 'one that is not in the file');
  assert.strictEqual(bitsOf(S.HOLLOW), null);
  assert.strictEqual(S.parseLyp('<layer-properties><properties><frame-color>#ff8000</frame-color><fill-color>#ffffff</fill-color><source>78/44@1</source></properties></layer-properties>')[0].frame, '#ff8000');
  // Drawn with it: every fourth pixel is full, the others are left.
  const { Raster } = await import(V + 'layout-raster.js'), r = new Raster(32, 4);
  r.of(0).fill.fill(0xffffffff);
  const px = r.compose([{ li: 0, color: [255, 255, 255], pattern: l[2].pattern }], [0, 0, 0]);
  const at = (x, y) => px[(y * 32 + x) * 4] > 100;
  assert.deepStrictEqual([at(0, 0), at(1, 0), at(4, 0), at(1, 1), at(0, 1), at(0, 2)], [true, false, true, true, false, true]);
});

test('unpacking: deflate, gzip and zlib give back what went in', async () => {
  const U = await import(V + 'unpack.js');
  const src = Buffer.concat([Buffer.from('abcabcabc'.repeat(900)), Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * i * 31) & 255))]);
  for (const level of [0, 1, 6, 9]) {
    assert.ok(Buffer.from(U.inflateRaw(zlib.deflateRawSync(src, { level }), src.length)).equals(src));
    assert.ok(Buffer.from(U.inflateZlib(zlib.deflateSync(src, { level }), src.length)).equals(src));
    assert.ok(Buffer.from(U.inflateGzip(zlib.gzipSync(src, { level }))).equals(src));
  }
  assert.throws(() => U.inflateRaw(zlib.deflateRawSync(src), src.length + 1), /damaged/);
  assert.throws(() => U.lz4Block(new Uint8Array([0xf0, 1, 2]), 100), /damaged/);
  // LZ4 with an overlapping copy: "ab" repeated.
  assert.strictEqual(Buffer.from(U.lz4Block(new Uint8Array([0x24, 97, 98, 2, 0, 0x10, 33]), 11)).toString(), 'ababababab!');
});

// ---- Files made by hand, for what the writers above never do ----------------

const rec = (t, d = []) => { const b = Buffer.alloc(4 + d.length); b.writeUInt16BE(b.length); b.writeUInt16BE(t, 2); Buffer.from(d).copy(b, 4); return b; };
const i4 = (...a) => { const b = Buffer.alloc(a.length * 4); a.forEach((v, i) => b.writeInt32BE(v, i * 4)); return b; };
const i2 = (...a) => { const b = Buffer.alloc(a.length * 2); a.forEach((v, i) => b.writeInt16BE(v, i * 2)); return b; };
const name = (s) => { const b = Buffer.from(s); return b.length & 1 ? Buffer.concat([b, Buffer.alloc(1)]) : b; };
const HEAD = [rec(0x0002, i2(600)), rec(0x0102, Buffer.alloc(24)), rec(0x0206, name('L')), rec(0x0305, [0x3e, 0x41, 0x89, 0x37, 0x4b, 0xc6, 0xa7, 0xf0, 0x39, 0x44, 0xb8, 0x2f, 0xa0, 0x9b, 0x5a, 0x54])];
const cell = (n, ...e) => [rec(0x0502, Buffer.alloc(24)), rec(0x0606, name(n)), ...e.flat(), rec(0x0700)];
const shape = (layer, ...xy) => [rec(0x0800), rec(0x0d02, i2(layer)), rec(0x0e02, i2(0)), ...xy.map((p) => rec(0x1003, i4(...p))), rec(0x1100)];
const sref = (n, x, y) => [rec(0x0a00), rec(0x1206, name(n)), rec(0x1003, i4(x, y)), rec(0x1100)];
const aref = (n, c, r, ...xy) => [rec(0x0b00), rec(0x1206, name(n)), rec(0x1302, i2(c, r)), rec(0x1003, i4(...xy)), rec(0x1100)];
const gds = (...c) => new Uint8Array(Buffer.concat([...HEAD, ...c.flat(), rec(0x0400)]));
const box = [0, 0, 100, 0, 100, 100, 0, 100, 0, 0];

test('GDSII: long polygons in several XY records, UTF-8 names, short records', async () => {
  const { parseGds } = await import(V + 'layout-gds.js');
  const { polyArea } = await import(V + 'layout-geom.js');
  // A comb whose outline is spread over two records of the same length.
  const pts = [0, 0];
  for (let i = 0; i < 20; i++) pts.push(i * 20, 100, i * 20 + 10, 100, i * 20 + 10, 10, i * 20 + 20, 10);
  pts.push(400, 0, 0, 0);
  const half = Math.ceil(pts.length / 4) * 2;
  const lay = parseGds(gds(cell('m\u00e9tal', shape(3, pts.slice(0, half), pts.slice(half)))));
  assert.strictEqual(lay.cells[0].name, 'm\u00e9tal');
  assert.strictEqual(polyArea(lay.cells[0].layers[0].pts), 20 * (10 * 100 + 10 * 10));
  const short = parseGds(gds(cell('a', shape(1, box), [rec(0x0800), rec(0x0d02), rec(0x0e02, [0]), rec(0x1003, [1, 2, 3]), rec(0x1100)])));
  assert.ok(short.notes.some((n) => /too short/.test(n)));
});

test('very deep, very repeated and self-containing hierarchies stay in bounds', async () => {
  const { parseGds } = await import(V + 'layout-gds.js');
  const G = await import(V + 'layout-geom.js');
  const R = await import(V + 'layout-raster.js');
  const deep = [cell('c0', shape(1, box))];
  for (let i = 1; i < 20000; i++) deep.push(cell(`c${i}`, sref(`c${i - 1}`, 0, 0)));
  const eight = [cell('c0', shape(1, box))];
  for (let i = 1; i < 40; i++) eight.push(cell(`c${i}`, ...[0, 1, 2, 3, 4, 5, 6, 7].map((k) => sref(`c${i - 1}`, k, k))));
  const grid = [cell('c', shape(1, [0, 0, 10, 0, 10, 10, 0, 10, 0, 0])), cell('t', aref('c', 32767, 32767, 0, 0, 32767 * 20, 0, 0, 32767 * 20)), cell('u', aref('t', 30000, 30000, 0, 0, 30000 * 3000, 0, 0, 30000 * 3000))];
  const self = [cell('A', shape(1, box), sref('B', 0, 0)), cell('B', sref('A', 5, 5))];
  for (const [what, c] of Object.entries({ deep, eight, grid, self })) {
    const lay = parseGds(gds(...c)), root = lay.tops[0], b = lay.cells[root].box, vis = new Uint8Array(lay.layers.length).fill(1);
    G.layerCounts(lay, root);
    const s = 200 / (b[2] - b[0]), view = { scale: s, tx: -b[0] * s, ty: b[3] * s };
    const r = new R.Render(lay, root, vis, view, 200, 200);
    for (let i = 0; i < 5; i++) { const t = performance.now(); if (r.step(20)) break; assert.ok(performance.now() - t < 1500, `${what}: a slice ends`); }
    R.annotations(lay, root, vis, view, 200, 200, { labels: true, cells: true });
    assert.ok(R.pick(lay, root, vis, b[0] + 5, b[1] + 5, 1).length <= 24, what);
    if (what === 'self') assert.ok(lay.notes.some((n) => /contains itself/.test(n)));
  }
});

test('many copies in one cell: the index draws and picks the same as looking at each', async () => {
  const { parseGds } = await import(V + 'layout-gds.js');
  const R = await import(V + 'layout-raster.js');
  const refs = [];
  for (let i = 0; i < 3000; i++) refs.push(...sref('c', (i % 60) * 150, Math.floor(i / 60) * 150));
  const lay = parseGds(gds(cell('c', shape(1, box)), cell('t', refs))), root = lay.tops[0], vis = new Uint8Array(1).fill(1);
  assert.ok(lay.cells[root].rbox);
  const paint = () => { const q = new R.Render(lay, root, vis, { scale: 0.1, tx: -200, ty: 500 }, 128, 128); while (!q.step(1000)); return [...q.r.compose([{ li: 0, color: [255, 255, 255], pattern: 0 }], [0, 0, 0])]; };
  const at = () => R.pick(lay, root, vis, 4550, 3050, 1).length + 10 * R.pick(lay, root, vis, 4625, 3125, 1).length;
  const a = paint(), n = at();
  lay.cells[root].rbox = null;
  assert.deepStrictEqual(paint(), a);
  assert.ok(new Set(a).size > 1, 'something is drawn');
  assert.deepStrictEqual([n, at()], [1, 1]);
});

test('OASIS: a damaged end keeps what was read, and a wild scale does not hang', async () => {
  const { parseOasis } = await import(V + 'layout-oasis.js');
  const text = (s) => [s.length, ...Buffer.from(s)];
  const file = (...b) => new Uint8Array([...Buffer.from('%SEMI-OASIS\r\n'), 1, ...text('1.0'), 0, 100, 1, ...b.flat()]);
  const rect = [20, 0b01111011, 1, 0, 5, 5, 0, 0];
  const cut = parseOasis(file(14, text('t'), rect, 99));
  assert.strictEqual(cut.cells[cut.tops[0]].flat, 1);
  assert.ok(cut.notes.some((n) => /damaged.*showing what came before/.test(n)));
  const nan = [0, 0, 0, 0, 0, 0, 0xf8, 0x7f];
  const lay = parseOasis(file(14, text('a'), rect, 14, text('t'), [18, 0b10110110, ...text('a'), 7, ...nan, 7, ...nan, 0, 0], 2));
  assert.ok(lay.cells.every((c) => !c.box || c.box.every(Number.isFinite)));
});

const LEF = `VERSION 5.8 ;
UNITS DATABASE MICRONS 1000 ; END UNITS
LAYER M1 TYPE ROUTING ; WIDTH 0.1 ; END M1
LAYER V1 TYPE CUT ; END V1
LAYER M2 TYPE ROUTING ; WIDTH 0.2 ; END M2
VIA gen VIARULE r ; CUTSIZE 0.1 0.1 ; LAYERS M1 V1 M2 ; CUTSPACING 0.1 0.1 ; ENCLOSURE 0.05 0.05 0.1 0.1 ; ROWCOL 1 2 ; END gen
NONDEFAULTRULE wide LAYER M1 WIDTH 0.3 ; END M1 END wide
MACRO constructor CLASS CORE ; SIZE 1 BY 2 ; PIN __proto__ DIRECTION INPUT ; PORT LAYER M1 ; RECT 0 0 0.1 0.1 ; END END __proto__ END constructor
END LIBRARY
`;
const DEF = `VERSION 5.8 ;
DESIGN constructor ;
UNITS DISTANCE MICRONS 1000 ;
DIEAREA ( 0 0 ) ( 10000 10000 ) ;
NONDEFAULTRULES 1 ; - ndr + LAYER M1 WIDTH 500 SPACING 100 ; END NONDEFAULTRULES
COMPONENTS 1 ; - u1 constructor + PLACED ( 1000 1000 ) N ; END COMPONENTS
NETS 4 ;
- a + ROUTED M1 (1000 5000) (2000 *) ;
- b + ROUTED M1 ( 1000 6000 ) ( 2000 * ) gen NEW M1 TAPER ( 1000 6500 ) ( 2000 * ) + NONDEFAULTRULE wide ;
- c + NONDEFAULTRULE ndr + ROUTED M1 ( 1000 8000 ) ( 2000 * );
- d + ROUTED M1 ( 1000 9000 ) ( 2000 *) ;
END NETS
END DESIGN
`;

test('DEF: wider rules, generated vias, glued brackets and odd names', async () => {
  const { parseDef } = await import(V + 'layout-lefdef.js');
  const lay = parseDef(DEF, [LEF]), top = lay.cells[lay.tops[0]];
  assert.strictEqual(top.kind, '', 'the design, not the macro of the same name');
  const heights = [];
  const li = lay.layers.findIndex((l) => l.name === 'M1');
  const m1 = top.layers.find((l) => l.li === li);
  for (let i = 0; i < m1.rects.length; i += 4) heights.push(m1.rects[i + 3] - m1.rects[i + 1]);
  assert.ok(heights.includes(100) && heights.includes(500), `widths drawn: ${heights}`);
  const via = lay.cells.find((c) => c.name === 'via gen');
  assert.deepStrictEqual(via.layers.map((l) => [lay.layers[l.li].name, [...l.box]]).sort(), [['M1', [-200, -100, 200, 100]], ['M2', [-250, -150, 250, 150]], ['V1', [-150, -50, 150, 50]]]);
});

test('LEF and DEF cut anywhere, or with words swapped, end in words', async () => {
  const { parseDef, parseLef } = await import(V + 'layout-lefdef.js');
  const ok = (f, what) => { try { f(); } catch (e) { assert.ok(!(e instanceof TypeError || e instanceof RangeError), `${what}: ${e.stack}`); } };
  for (let n = 0; n < DEF.length; n++) ok(() => parseDef(DEF.slice(0, n), [LEF]), `def at ${n}`);
  for (let n = 0; n < LEF.length; n++) { ok(() => parseLef(LEF.slice(0, n)), `lef at ${n}`); ok(() => parseDef(DEF, [LEF.slice(0, n)]), `lef beside at ${n}`); }
  const words = DEF.split(/(\s+)/);
  for (let i = 0; i < words.length; i += 2) for (const w of ['constructor', ';', '-1e999', '(', 'END']) ok(() => parseDef([...words.slice(0, i), w, ...words.slice(i + 1)].join(''), [LEF]), `${w} at ${i}`);
  const cut = parseDef(DEF.slice(0, DEF.indexOf('- d') + 20), [LEF]);
  assert.ok(cut.notes.some((s) => /showing what came before/.test(s)));
});

test('DEF before placement: no cell is drawn wider than a few sites, nor past its row; a cut file says so', async () => {
  const { parseDef } = await import(V + 'layout-lefdef.js');
  const comp = (n, m, x, y) => `- ${n} ${m} ${x === undefined ? '' : `+ FIXED ( ${x} ${y} ) N `};`;
  const def = (comps, n = comps.length) => `VERSION 5.8 ;
DESIGN early ;
UNITS DISTANCE MICRONS 1000 ;
DIEAREA ( 0 0 ) ( 47000 5440 ) ;
ROW r0 unit 500 0 N DO 100 BY 1 STEP 460 0 ;
ROW r1 unit 500 2720 N DO 100 BY 1 STEP 460 0 ;
COMPONENTS ${n} ;
${comps.join('\n')}
END COMPONENTS
END DESIGN
`;
  const width = (lay, name) => Math.round(lay.cells.find((c) => c.name === name).box[2] * lay.um * 1000);
  const taps = [comp('t1', 'tap', 500, 0), comp('t2', 'tap', 13380, 0), comp('t3', 'tap', 500, 2720), comp('e1', 'end', 45580, 0)];
  const early = parseDef(def([...taps, ...Array.from({ length: 40 }, (_, i) => comp(`u${i}`, 'nand'))]), []);
  assert.deepStrictEqual([width(early, 'tap'), width(early, 'end')], [1380, 920]);
  assert.ok(early.notes.some((s) => /Most cells are not placed yet, so nothing tells how wide/.test(s)), early.notes.join());
  assert.ok(!early.notes.some((s) => /estimated from the spacing|cut off/.test(s)));
  assert.ok(early.cells[early.tops[0]].box[2] <= 47000);
  // All placed: the distances are the widths, up to the row's end.
  const full = parseDef(def([comp('t1', 'tap', 500, 0), comp('a', 'nand', 960, 0), comp('b', 'inv', 2340, 0), comp('e1', 'end', 45580, 0), comp('c', 'nand')]), []);
  assert.deepStrictEqual([width(full, 'tap'), width(full, 'nand'), width(full, 'end')], [460, 1380, 920]);
  assert.ok(full.notes.includes('1 cell is not placed yet and not drawn.'), full.notes.join());
  // Cut off within a cell: that one is not "unplaced".
  const all = def(taps, 1000), cut = parseDef(all.slice(0, all.indexOf('- e1') + 9), []);
  assert.deepStrictEqual([cut.stats.components, cut.stats.unplaced], [3, 0]);
  assert.ok(cut.notes.some((s) => /no END DESIGN.*says it has 1,000 cells; 3 are here/.test(s)), cut.notes.join());
});

test('a packed layout is a layout; other packed files are not', () => {
  const { classify } = require('./filebrowser');
  for (const n of ['chip.gds.gz', 'Top.OAS.GZ', 'final.def.gz']) assert.strictEqual(classify(n).viewer, 'layout', n);
  for (const n of ['chip.gz', 'notes.txt.gz', '.gds.gz', 'gds.gz', 'a.sh.gz']) assert.notStrictEqual(classify(n).viewer, 'layout', n);
});
