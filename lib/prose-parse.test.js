const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const fx = (n) => fs.readFileSync(path.join(__dirname, '../e2e/fixtures/viewers', n), 'utf8');

test('Markdown: outline, front matter, maths against money', async () => {
  const { parseMarkdown, slugger } = await import('../public/viewers/md-parse.js');
  const m = parseMarkdown(fx('notes.md'));
  assert.deepStrictEqual(m.outline.map((o) => o.text), ['Motor controller bring-up', 'Thermal']);
  assert.ok(m.front);
  assert.ok(!/title: Bring-up/.test(m.html) && /\$5 to \$6/.test(m.html));
  assert.match(m.html, /<table/);
  assert.ok(!/data-math="block"/.test(parseMarkdown('a$$x+y$$').html), 'a formula of its own starts a line');
  assert.match(parseMarkdown('text\n$$x$$').html, /<p>text<\/p>\s*<div data-math="block">x</);
  assert.strictEqual(parseMarkdown('price $$$$ here, $x$ there').html.trim(), '<p>price $$$$ here, <span data-math="inline">x</span> there</p>');
  assert.match(m.html, /R_\{\\theta JA\}/);
  const s = slugger();
  assert.deepStrictEqual(['A b!', 'A b', 'μ C'].map(s), ['a-b', 'a-b-1', 'μ-c']);
});

test('Markdown: long hostile input stays quick', async () => {
  const { parseMarkdown } = await import('../public/viewers/md-parse.js');
  for (const s of ['$'.repeat(20000), '$a '.repeat(10000), '['.repeat(5000), '> '.repeat(400) + 'x', '[^1]: '.repeat(3000)]) {
    const t = Date.now();
    try { parseMarkdown(s); } catch (_) { /* an error message is fine, hanging isn't */ }
    assert.ok(Date.now() - t < 1500, `${s.slice(0, 6)} took ${Date.now() - t} ms`);
  }
});

test('terminal text: colours, progress bars, links', async () => {
  const { parseAnsi, applyReturns } = await import('../public/viewers/ansi.js');
  assert.deepStrictEqual(parseAnsi('\x1b[1;31mred\x1b[0m plain').map((r) => [r.text, r.fg, !!r.bold]), [['red', 1, true], [' plain', null, false]]);
  assert.strictEqual(parseAnsi('\x1b[38;5;196mx')[0].fg, '#ff0000');
  assert.strictEqual(parseAnsi('\x1b[38;2;1;2;3mx')[0].fg, '#010203');
  assert.strictEqual(parseAnsi('\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\').map((r) => r.text).join(''), 'link');
  assert.strictEqual(applyReturns('  5%\r 50%\r100%\nok\r\nabc\b\bx'), '100%\nok\nax');
});

test('a notebook written by nbformat', async () => {
  const { parseNotebook } = await import('../public/viewers/notebook-parse.js');
  const n = parseNotebook(fx('cycling.ipynb'));
  assert.deepStrictEqual([n.language, n.cells.length], ['python', 7]);
  assert.deepStrictEqual(n.cells.map((c) => c.outputs.map((o) => o.kind).join()), ['', 'text,text', 'html', '', 'image', 'note', 'error']);
  assert.throws(() => parseNotebook('{'), /not valid JSON/);
  assert.throws(() => parseNotebook('{}'), /no notebook cells/);
  const v3 = parseNotebook(JSON.stringify({ worksheets: [{ cells: [{ cell_type: 'code', input: ['a\n', 'b'], prompt_number: 3, outputs: [{ output_type: 'pyout', text: ['1'] }] }] }] }));
  assert.deepStrictEqual([v3.cells[0].source, v3.cells[0].count, v3.cells[0].outputs[0].text], ['a\nb', 3, '1']);
});

test('SVG: always a size, always the namespace', async () => {
  const { prepareSvg } = await import('../public/viewers/svg-parse.js');
  const a = prepareSvg(fx('hostile.svg'));
  assert.strictEqual(a.width / a.height, 1.5);
  assert.match(a.text, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  const b = prepareSvg('<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x "<svg>">]><!-- <svg> --><svg:svg xmlns:svg="http://www.w3.org/2000/svg" width="100mm" height="50mm"/>');
  assert.strictEqual(b.label, '100mm × 50mm');
  assert.match(b.text, /<\/|\/>/);
  assert.strictEqual(prepareSvg('<html></html>'), null);
});

test('Markdown: a long file is formatted in linear time and in pieces', async () => {
  const { parseMarkdown } = await import('../public/viewers/md-parse.js');
  const part = (i) => `## Heading ${i}\n\nSome *text* and \`code\`.\n\n| a | b |\n|--|--|\n| ${i} | 2 |\n\n`;
  const src = Array.from({ length: 6000 }, (_, i) => part(i)).join('');
  const t = Date.now(), m = parseMarkdown(src);
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
  assert.strictEqual(m.outline.length, 6000);
  assert.ok(m.parts.length > 5);
  assert.strictEqual(m.parts.join(''), m.html);
  // <details> around Markdown is never cut in two
  const d = parseMarkdown(`<details><summary>More</summary>\n\n${src.slice(0, 200000)}\n\n</details>\n\nafter\n`);
  assert.ok(d.parts[0].includes('<details>') && d.parts[0].includes('</details>'));
});

test('Markdown: a formula block ends the paragraph before it', async () => {
  const { parseMarkdown } = await import('../public/viewers/md-parse.js');
  assert.match(parseMarkdown('text\n$$x$$\nmore\n').html, /^<p>text<\/p>\n<div data-math="block">x<\/div>\n<p>more<\/p>/);
});

test('Markdown: a heading about an entity is listed as it is shown', async () => {
  const { parseMarkdown } = await import('../public/viewers/md-parse.js');
  assert.deepStrictEqual(parseMarkdown('# Write `&lt;` for <\n\n# A & B\n').outline.map((o) => o.text), ['Write &lt; for <', 'A & B']);
});
