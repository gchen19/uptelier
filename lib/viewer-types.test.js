const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { VIEWERS, viewerFor } = require('./viewer-types');
const { classify } = require('./filebrowser');

test('viewer types: every extension belongs to one viewer', () => {
  const seen = new Map();
  for (const [v, exts] of Object.entries(VIEWERS)) {
    for (const e of exts) {
      assert.match(e, /^[a-z0-9_]+$/);
      assert.ok(!seen.has(e), `${e} is in both ${seen.get(e)} and ${v}`);
      seen.set(e, v);
    }
  }
});

test('viewer types: the client registry has a module file for every viewer', async () => {
  const dir = path.join(__dirname, '..', 'public', 'viewers');
  const { VIEWERS: client } = await import('../public/viewers/registry.js');
  for (const v of Object.keys(VIEWERS)) {
    assert.ok(client[v], `registry.js has no ${v}`);
    assert.ok(fs.existsSync(path.join(dir, client[v].module)), `${client[v].module} is missing`);
  }
});

test('viewer types: classify hands them out as inert bytes', () => {
  assert.deepStrictEqual(classify('part.STEP'), { kind: 'view', viewer: 'cad', mime: 'application/octet-stream', inline: true });
  assert.strictEqual(classify('a.svg').mime, 'application/octet-stream');
  for (const [name, viewer] of [['a.stl', 'mesh'], ['a.glb', 'mesh'], ['b.kicad_pcb', 'ecad'], ['s.kicad_wks', 'ecad'], ['d.pdf', 'pdf'], ['old.PHO', 'gerber'], ['b.gm2', 'gerber']]) {
    assert.deepStrictEqual(classify(name), { kind: 'view', viewer, mime: 'application/octet-stream', inline: true }, name);
  }
  // Names that usually mean something else stay with their own kind.
  for (const name of ['Token.sol', 'map.gml', 'game.gba', 'radio.pls', 'top.ncd']) assert.notStrictEqual(classify(name).kind, 'view', name);
  assert.strictEqual(classify('old.sch').kind, 'text');
  assert.strictEqual(classify('a.html').kind, 'text');
  assert.strictEqual(viewerFor('exe'), null);
});
