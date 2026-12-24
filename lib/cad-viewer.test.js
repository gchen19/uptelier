'use strict';
// The CAD readers behind public/viewers/cad.js: OpenCascade (wasm) on a small
// STEP file, and the FreeCAD project reader.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const fixture = (f) => fs.readFileSync(path.join(__dirname, '../e2e/fixtures/viewers', f));
const load = () => import('../public/viewers/fcstd-parse.js');
const occt = () => require('../public/vendor/occt-import-js/occt-import-js.js')({ locateFile: (f) => path.join(__dirname, '../public/vendor/occt-import-js', f) });

// Just enough of a zip reader for the fixture.
function unzip(b) {
  const out = {};
  let at = b.readUInt32LE(b.length - 6), n = b.readUInt16LE(b.length - 12);
  for (; n > 0; n--) {
    const size = b.readUInt32LE(at + 20), nl = b.readUInt16LE(at + 28), xl = b.readUInt16LE(at + 30), cl = b.readUInt16LE(at + 32), lo = b.readUInt32LE(at + 42);
    const name = b.toString('utf8', at + 46, at + 46 + nl), from = lo + 30 + b.readUInt16LE(lo + 26) + b.readUInt16LE(lo + 28), raw = b.subarray(from, from + size);
    out[name] = b.readUInt16LE(at + 10) ? zlib.inflateRawSync(raw) : raw;
    at += 46 + nl + xl + cl;
  }
  return out;
}

test('STEP: an assembly with part names and colours', async () => {
  const o = await occt();
  const r = o.ReadStepFile(new Uint8Array(fixture('bracket.step')), null);
  assert.strictEqual(r.success, true);
  assert.strictEqual(r.meshes.length, 3);
  const names = [];
  const walk = (n) => { names.push(n.name); n.children.forEach(walk); };
  walk(r.root);
  // Placements of one shape carry the shape's name, not their own.
  assert.deepStrictEqual(names.filter(Boolean), ['bracket', 'plate', 'pin', 'pin']);
  assert.ok(r.meshes.every((m) => m.color && m.brep_faces.length > 2));
});

test('FreeCAD: what is visible, its labels and colours, and shapes that open', async () => {
  const { parseDocument, parseGui, resolve } = await load();
  const z = unzip(fixture('bracket.FCStd'));
  const { instances, notes } = resolve(parseDocument(z['Document.xml'].toString()), parseGui(z['GuiDocument.xml'].toString()), (f) => z[f] || null);
  assert.deepStrictEqual(instances.map((i) => i.path.at(-1)), ['Base plate', 'Peg']);
  assert.strictEqual(notes.hidden, 1);
  const o = await occt();
  for (const i of instances) assert.strictEqual(o.ReadBrepFile(new Uint8Array(z[i.file]), null).success, true);
});

test('FreeCAD: matrices invert, and links that point at themselves end', async () => {
  const { matrix, multiply, invert, parseDocument, resolve } = await load();
  const m = matrix([1, 2, 3], [0, 0, Math.SQRT1_2, Math.SQRT1_2]);
  multiply(m, invert(m)).forEach((v, i) => assert.ok(Math.abs(v - (i % 5 ? 0 : 1)) < 1e-9));
  const xml = `<Document><Objects><Object type="App::Link" name="A"/></Objects><ObjectData><Object name="A"><Properties>
    <Property name="LinkedObject" type="App::PropertyXLink"><XLink file="" name="A"/></Property></Properties></Object></ObjectData></Document>`;
  assert.deepStrictEqual(resolve(parseDocument(xml), new Map()).instances, []);
});

test('FreeCAD: groups that double at every level, and unclosed comments, end quickly', async () => {
  const { parseDocument, resolve } = await load();
  const names = Array.from({ length: 50 }, (_, i) => `G${i}`);
  const xml = `<Document><Objects>${names.map((n) => `<Object type="App::Part" name="${n}"/>`).join('')}</Objects><ObjectData>${names.map((n, i) => `<Object name="${n}"><Properties><Property name="Group"><LinkList><Link value="G${i + 1}"/><Link value="G${i + 1}"/></LinkList></Property></Properties></Object>`).join('')}</ObjectData></Document>`;
  const t = Date.now();
  assert.deepStrictEqual(resolve(parseDocument(xml), new Map()).instances, []);
  assert.strictEqual(parseDocument('<!--'.repeat(200000)).size, 0);
  assert.strictEqual(parseDocument('<!-- <Object/> --><Objects><Object type="A" name="x"/></Objects>').size, 1);
  assert.ok(Date.now() - t < 3000, 'took too long');
});
