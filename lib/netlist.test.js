'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const load = () => import('../public/viewers/netlist-parse.js');
const text = fs.readFileSync(path.join(__dirname, '..', 'e2e', 'fixtures', 'viewers', 'blinker.yosys'), 'utf8');

test('netlist: recognises a Yosys file and nothing else', async () => {
  const { looksLikeNetlist, parseDesign } = await load();
  assert.equal(looksLikeNetlist(text), true);
  assert.equal(looksLikeNetlist('{"modules":{"a":{"ports":{},"cells":{}}}}'), true);
  assert.equal(looksLikeNetlist('{"name":"x","modules":["a"]}'), false);
  assert.equal(looksLikeNetlist('[1,2]'), false);
  assert.throws(() => parseDesign(text.slice(0, 500)), /complete JSON/);
  assert.throws(() => parseDesign('{"modules":[]}'), /not a Yosys/);
});

test('netlist: summary, labels and hierarchy', async () => {
  const { parseDesign, summary } = await load();
  const s = summary(parseDesign(text));
  assert.deepEqual(s.modules.map((m) => [m.label, m.top, m.cells, m.registers]), [['blinker', true, 4, 1], ['counter (WIDTH=8)', false, 7, 8]]);
  assert.deepEqual(s.modules[0].subs.map((x) => [x.label, x.count]), [['counter (WIDTH=8)', 1]]);
});

test('netlist: graph joins pins, slices buses and labels constants', async () => {
  const { parseDesign, indexModule, buildGraph, toElk } = await load();
  const g = buildGraph(indexModule(parseDesign(text), 'blinker'));
  const u = g.nodes.find((n) => n.id === 'c:u_cnt'), pin = (n) => u.pins.find((p) => p.name === n);
  assert.equal(u.sub, true); assert.equal(u.label, 'counter (WIDTH=8)');
  assert.equal(pin('limit').note, "8'hc7"); assert.equal(pin('en').note, '1');
  assert.equal(pin('d').slice, 'to [7:4]'); assert.equal(pin('load').slice, '[3]');
  assert.equal(g.edges.filter((e) => e.from === 'p:clk').length, 2);
  const elk = toElk(g), ports = new Set(elk.children.flatMap((c) => c.ports.map((p) => p.id)));
  for (const e of elk.edges) assert.ok(ports.has(e.sources[0]) && ports.has(e.targets[0]));
});

test('netlist: details, names and search', async () => {
  const { parseDesign, indexModule, describeNode, describeNet, search, pretty, paramText, bitsText } = await load();
  const ix = indexModule(parseDesign(text), 'blinker');
  const n = describeNode(ix, 'c:u_cnt');
  assert.match(n.src[0], /^counter\.v:14/);
  assert.equal(n.pins.find((p) => p.name === 'd').net, "{sel, 4'h0}");
  const net = describeNet(ix, 'p:clk|clk');
  assert.equal(net.name, 'clk'); assert.equal(net.count, 2);
  assert.equal(search(ix, 'led')[0].text, 'led');
  assert.equal(describeNode(ix, 'c:gone'), null); assert.equal(describeNet(ix, 'nonsense'), null);
  assert.equal(pretty('$counter.v:6$eq$10_Y'), 'eq#10'); assert.equal(pretty('$0\\q[7:0]'), 'q (next)'); assert.equal(pretty('\\a.b'), 'a.b'); assert.equal(pretty('$procmux$17'), 'procmux#17');
  assert.equal(paramText('00000000000000000000000000001000'), '8'); assert.equal(paramText('1'.repeat(40)), "40'hffffffffff"); assert.equal(paramText('LOW'), 'LOW');
  assert.equal(bitsText(ix, ['x', 'x']), "2'bx");
});

test('netlist: high-fanout nets become labels, big modules are drawn in parts', async () => {
  const { parseDesign, indexModule, buildGraph, neighbourhood } = await load();
  const cells = {};
  for (let i = 0; i < 3000; i++) cells[`g${i}`] = { type: '$_DFF_P_', port_directions: { C: 'input', D: 'input', Q: 'output' }, connections: { C: [2], D: [i + 3], Q: [i + 4] } };
  const design = parseDesign(JSON.stringify({ creator: 'Yosys', modules: { m: { ports: { clk: { direction: 'input', bits: [2] }, d: { direction: 'input', bits: [3] } }, cells, netnames: { clk: { bits: [2] } } } } }));
  const ix = indexModule(design, 'm');
  const part = neighbourhood(ix, ['c:g1500']);
  assert.ok(part.size <= 36 && part.has('c:g1499') && !part.has('p:clk'));
  const g = buildGraph(ix, part);
  assert.ok(g.nodes.every((n) => n.pins.find((p) => p.name === 'C').note === 'clk'));
  assert.equal(g.edges.length, part.size - 1);
});

test('netlist: odd input does not throw anything but plain errors', async () => {
  const { parseDesign, summary, indexModule, buildGraph, toElk, describeNode } = await load();
  const odd = { modules: { __proto__x: { ports: { a: null, b: { direction: 'inout', bits: [1] }, c: {} }, cells: { x: null, y: { type: 5, connections: { A: 'no', B: [1, '0', 'z'], Y: [2] } }, z: { type: '$and', connections: { A: [9], Y: [9] } } }, netnames: { n: null, k: { bits: 'x' } } }, e: {} } };
  const d = parseDesign(JSON.stringify(odd));
  summary(d);
  const ix = indexModule(d, '__proto__x');
  toElk(buildGraph(ix));
  for (const n of ix.nodes) describeNode(ix, n.id);
});

test('netlist: pins named like object members, and huge source notes', async () => {
  const { parseDesign, indexModule, buildGraph, describeNode } = await load();
  const cells = { a: { type: '$buf', port_directions: {}, attributes: { src: 'x'.repeat(1e6) }, connections: { constructor: [2], toString: [3], Y: [4] } } };
  const ix = indexModule(parseDesign(JSON.stringify({ modules: { m: { ports: { constructor: { direction: 'input', bits: [2] } }, cells, netnames: {} } } })), 'm');
  const d = structuredClone(describeNode(ix, 'c:a')); // what the worker does with it
  assert.deepEqual(d.pins.map((p) => p.dir), ['input', 'input', 'output']);
  assert.ok(d.src.join().length <= 4000);
  assert.equal(structuredClone(buildGraph(ix)).edges.length, 1);
});

test('netlist: a dot is a fork of one net, not where nets meet at a pin', async () => {
  const { applyLayout } = await load();
  const e = (net) => ({ net });
  const g = applyLayout({ nodes: [], edges: [e('a'), e('a'), e('b')] }, { edges: [
    { id: 'e0', sections: [{ startPoint: { x: 0, y: 0 }, endPoint: { x: 10, y: 0 } }], junctionPoints: [{ x: 5, y: 0 }, { x: 8, y: 0 }] },
    { id: 'e1', sections: [{ startPoint: { x: 0, y: 0 }, bendPoints: [{ x: 5, y: 0 }], endPoint: { x: 5, y: 9 } }] },
    { id: 'e2', sections: [{ startPoint: { x: 8, y: 9 }, bendPoints: [{ x: 8, y: 0 }], endPoint: { x: 10, y: 0 } }], junctionPoints: [{ x: 8, y: 0 }] },
  ] });
  assert.deepEqual(g.edges.map((x) => x.dots), [[5, 0], [], []]);
});

test('netlist: "more around it" always adds something while there is more', async () => {
  const { parseDesign, indexModule, neighbourhood, grow } = await load();
  const cells = {};
  for (let i = 0; i < 300; i++) cells[`g${i}`] = { type: '$_NOT_', port_directions: { A: 'input', Y: 'output' }, connections: { A: [i + 2], Y: [i + 3] } };
  const ix = indexModule(parseDesign(JSON.stringify({ modules: { m: { ports: {}, cells, netnames: {} } } })), 'm');
  let set = neighbourhood(ix, ['c:g0']);
  for (let i = 0; i < 5; i++) { const next = grow(ix, set, 'c:g0'); assert.ok(next.size > set.size && next.size <= set.size + 40); set = next; }
});

test('netlist: an empty file says so', async () => {
  const { parseDesign } = await load();
  assert.throws(() => parseDesign(' \n'), /This file is empty/);
  assert.throws(() => parseDesign('{"modules":'), /not complete JSON/);
});
