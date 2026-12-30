// Column widths of tables in messages and formatted files: public/table-fit.js.
const test = require('node:test');
const assert = require('node:assert');
const { fit } = require('../public/table-fit.js');
const { renderMarkdown } = require('../public/claude-chat.js');

const PROSE = 'Two pairs were not kept on the inner layer, the rest is clean';
const HASH = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';

test('short columns are left alone, sentences get room', () => {
  assert.deepStrictEqual(fit([['arm', 'has'], ['plain', PROSE]]).cols, ['', 'tf-long']);
  assert.deepStrictEqual(fit([['a', 'b', 'c', 'd'], ['1', '2', 'some words in here', PROSE]]).cols, ['', '', 'tf-mid', 'tf-wide']);
  assert.deepStrictEqual(fit([['A heading of many words over numbers'], ['12']]).cols, ['']);
});

test('the first column is held only in a wide table, and only if it is short', () => {
  assert.strictEqual(fit([['a', 'b', 'c'], ['1', '2', '3']]).pin, false);
  assert.strictEqual(fit([['a', 'b', 'c', 'd'], ['1', '2', '3', '4']]).pin, true);
  assert.strictEqual(fit([['a', 'b', 'c', 'd'], [PROSE, '2', '3', '4']]).pin, false);
});

test('only a very long word may break, and its column stays wide', () => {
  const f = fit([['File', 'Hash'], ['a.js', HASH]]);
  assert.deepStrictEqual([f.cols, f.cell(HASH), f.cell(PROSE)], [['', 'tf-long'], 'tf-any', '']);
});

test('text without spaces is not squeezed to one letter a line', () => {
  assert.deepStrictEqual(fit([['項目', 'x'], ['配線の状態', '1']]).cols, ['tf-mid', '']);
});

test('rows of uneven length, and none', () => {
  assert.deepStrictEqual(fit([['a'], ['1', PROSE], []]).cols, ['', 'tf-long']);
  assert.deepStrictEqual(fit([]).cols, []);
});

test('a message: the classes go by the text without its marks', () => {
  const h = renderMarkdown(`| Board | b | c | Notes |\n|---|---|---|---|\n| [\`router_1054\`](https://example.com/a/very/long/address/of/a/board) | 2 | ${HASH} | ${PROSE} |`);
  assert.match(h, /<table class="tf-pin"><thead><tr><th>Board<\/th><th>b<\/th><th class="tf-wide">c<\/th><th class="tf-wide">Notes<\/th>/);
  assert.match(h, new RegExp(`<td class="tf-any">${HASH}</td>`));
});

test('a row with more cells than the heading: the extra column gets its width too', () => {
  const h = renderMarkdown(`| Command | Why |\n|---|---|\n| ps | ${PROSE} | ${HASH} |`);
  assert.match(h, new RegExp(`<td class="tf-long tf-any">${HASH}</td>`));
});
