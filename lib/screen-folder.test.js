'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ScreenFolders } = require('./screen-folder');

const running = (path) => ({ path, atPrompt: false }), prompt = (path) => ({ path, atPrompt: true });

test('a folder read off the screen while a line ran does not outlive a cd', () => {
  const f = new ScreenFolders();
  f.note('s:0', running('C:\\proj'), { lines: ['PS C:\\proj> echo hi'] });
  assert.strictEqual(f.of('s:0', running('C:\\proj')), 'C:\\proj');
  assert.strictEqual(f.of('s:0', prompt('C:\\proj\\hw parts')), 'C:\\proj\\hw parts', 'at once, before the next pass');
  f.note('s:0', prompt('C:\\proj\\hw parts'));
  // Nor is it what a program started from the new folder is shown with.
  assert.strictEqual(f.of('s:0', running('C:\\proj\\hw parts')), 'C:\\proj\\hw parts');
});

test('a shell inside another, and an agent: the screen and the record say where', () => {
  const f = new ScreenFolders(), w = running('C:\\start');
  f.note('s:0', w, { lines: ['PS C:\\start> cd D:\\b', 'PS D:\\b> ', ''] });
  assert.strictEqual(f.of('s:0', w), 'D:\\b', 'the last prompt');
  f.note('s:0', w, { lines: ['no prompt in sight'] });
  assert.strictEqual(f.of('s:0', w), 'D:\\b');
  f.note('s:0', w, { agent: 'claude', recordCwd: 'E:\\work', lines: ['PS C:\\quoted> '] });
  assert.strictEqual(f.of('s:0', w), 'E:\\work');
  f.note('s:0', w, { agent: 'claude' });
  assert.strictEqual(f.of('s:0', w), 'E:\\work', 'no record: what was known');
  f.delete('s:0');
  assert.strictEqual(f.of('s:0', w), 'C:\\start');
  f.note('s:1', running('x'), { lines: ['PS \\\\nas\\cad> dir'] });
  assert.deepStrictEqual([...f.keys()], ['s:1']);
});
