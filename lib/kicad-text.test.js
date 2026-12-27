'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const load = () => import('../public/viewers/kicad-text.js');

test('a whole KiCad file is told from a cut, empty or foreign one', async () => {
  const { problem } = await load();
  const board = fs.readFileSync(path.join(__dirname, '..', 'e2e', 'fixtures', 'board.kicad_pcb'), 'utf8');
  assert.equal(problem(board, 'kicad_pcb'), '');
  for (const part of [0.2, 0.5, 0.9]) assert.match(problem(board.slice(0, board.length * part), 'kicad_pcb'), /cut off/);
  // Brackets inside a string, and an escaped quote, are not structure.
  assert.equal(problem('(kicad_sch (text "a ) \\" ( b"))', 'kicad_sch'), '');
  assert.match(problem('(kicad_sch (text "open', 'kicad_sch'), /cut off/);
  assert.match(problem(' \n', 'kicad_sch'), /empty/);
  assert.match(problem('(kicad_pcb)', 'kicad_sch'), /not a KiCad schematic/);
  assert.match(problem('hello', 'kicad_pcb'), /not a KiCad board/);
  assert.equal(problem('{"meta":{}}', 'kicad_pro'), '');
  assert.match(problem('{"meta":', 'kicad_pro'), /not a complete/);
});

test('KiCad 5 files are recognised, later ones are not taken for them', async () => {
  const { isLegacy, modernSheet, EMPTY_PAGE, problem, extOf } = await load();
  assert.ok(isLegacy('EESchema Schematic File Version 4\n'));
  assert.ok(isLegacy('(kicad_pcb (version 20171130) (host pcbnew 5.1.0)'));
  assert.ok(isLegacy('update=1\n[general]\n') === false && isLegacy('[general]\nversion=1'));
  assert.ok(!isLegacy('(kicad_sch (version 20211123) (generator eeschema))'));
  assert.equal(problem(modernSheet('(page_layout (setup))'), 'kicad_wks'), '');
  assert.equal(problem(EMPTY_PAGE, 'kicad_sch'), '');
  assert.equal(extOf('a.b.KICAD_SCH'), 'kicad_sch');
  assert.equal(extOf('kicad_sch'), '');
});

test('the sheets inside a sheet, and where they are', async () => {
  const { subSheets, joinSheet } = await import('../public/viewers/kicad-text.js');
  assert.deepStrictEqual(subSheets('(property "Sheetname" "P") (property "Sheetfile" "sheets/power.kicad_sch" (at 1 2 0))\n(property "Sheet file" "a \\"b\\".kicad_sch") (property "Sheetfile" "sheets/power.kicad_sch")'),
    ['sheets/power.kicad_sch', 'a "b".kicad_sch']);
  assert.strictEqual(joinSheet('', 'sheets/power.kicad_sch'), 'sheets/power.kicad_sch');
  assert.strictEqual(joinSheet('sheets', '..\\io\\./usb.kicad_sch'), 'io/usb.kicad_sch');
  for (const out of ['../x.kicad_sch', '/etc/x.kicad_sch', 'C:\\x.kicad_sch', '${LIB}/x.kicad_sch', 'http://h/x.kicad_sch']) assert.strictEqual(joinSheet('', out), null, out);
});

test('a drawing sheet that repeats a part without end is not drawn', async () => {
  const { problem } = await load();
  const sheet = (n) => `(kicad_wks (rect (start 0 0) (end 1 1) (repeat ${n}) (incrx 1)))`;
  assert.equal(problem(sheet(100), 'kicad_wks'), '');
  assert.match(problem(sheet(100000000), 'kicad_wks'), /repeats a part/);
});
