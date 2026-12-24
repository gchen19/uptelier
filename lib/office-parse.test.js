const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const fx = (n) => fs.readFileSync(path.join(__dirname, '../e2e/fixtures/viewers', n));
const presets = () => JSON.parse(fs.readFileSync(path.join(__dirname, '../public/vendor/ooxml-presets/presets.json'), 'utf8'));

test('XML: entities, CDATA, comments; an entity bomb stays small', async () => {
  const { parseXml, find, child } = await import('../public/viewers/xml.js');
  const x = parseXml('<?xml version="1.0"?><a:r xmlns:a="u"><!-- <b/> --><a:t k="1 &lt; 2">x &amp; &#956;<![CDATA[<y>]]></a:t><a:e/></a:r>');
  assert.strictEqual(find(x, 't').attrs.k, '1 < 2');
  assert.strictEqual(find(x, 't').text, 'x & μ<y>');
  assert.ok(child(find(x, 'r'), 'e'));
  const bomb = '<!DOCTYPE z [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;">]><z>&b;</z>';
  let text = '';
  try { text = find(parseXml(bomb), 'z').text; } catch (_) { /* refusing is fine too */ }
  assert.ok(text.length < 10);
});

test('zip parts: relative targets stay inside the package', async () => {
  const { resolvePart, openZip } = await import('../public/viewers/ooxml.js');
  assert.strictEqual(resolvePart('ppt/slides/slide1.xml', '../media/a.png'), 'ppt/media/a.png');
  assert.strictEqual(resolvePart('ppt/slides/slide1.xml', '/ppt/x.xml'), 'ppt/x.xml');
  assert.ok(!resolvePart('a/b.xml', '../../../etc/passwd').includes('..'));
  assert.throws(() => openZip(Buffer.from('PK nothing')), Error);
});

test('shape geometry', async () => {
  const { shapePaths, evalFormula } = await import('../public/viewers/pptx-geom.js');
  assert.strictEqual(evalFormula('*/ 10 3 2', Number), 15);
  assert.strictEqual(evalFormula('pin 0 50 20', Number), 20);
  const all = presets();
  let n = 0;
  for (const [name, def] of Object.entries(all)) {
    for (const p of shapePaths(def, 200, 100).paths) for (const c of p.cmds) assert.ok(c.slice(1).every(Number.isFinite), `${name} ${c}`);
    n++;
  }
  assert.ok(n > 180, `${n} shapes`);
  assert.deepStrictEqual(shapePaths(all.rect, 200, 100).paths[0].cmds.filter((c) => c[0] !== 'Z').slice(0, 4).map((c) => c.slice(1)), [[0, 0], [200, 0], [200, 100], [0, 100]]);
});

test('slides written by python-pptx', async () => {
  const { openDeck } = await import('../public/viewers/pptx-parse.js');
  const d = openDeck(fx('review.pptx'), presets());
  assert.strictEqual(d.slides.length, 3);
  const all = [0, 1, 2].map((i) => d.slide(i));
  assert.deepStrictEqual(all.map((s) => s.title), ['Motor controller rev C', 'What changed', 'Efficiency']);
  assert.match(all[0].notes, /thermal result/);
  assert.match(all[1].text, /Wider copper on VBUS/);
  const kinds = JSON.stringify(all[2].nodes);
  assert.match(kinds, /Rev C/); // the chart's series
  assert.match(kinds, /3V3/); // the table
  assert.match(kinds, /Ready/);
});

test('chart axes', async () => {
  const { niceScale } = await import('../public/viewers/chart-parse.js');
  const s = niceScale(90.4, 95.2, 6);
  assert.ok(s.min <= 90.4 && s.max >= 95.2 && (s.max - s.min) / s.step < 15);
});

test('Word: comments, headings, tracked changes, charts as pictures', async () => {
  const { readComments, headingStyles, hasChanges, rewritePart, styleClass } = await import('../public/viewers/doc-parse.js');
  const { openZip } = await import('../public/viewers/ooxml.js');
  const z = openZip(fx('report.docx'));
  const c = readComments(z.xml('word/comments.xml'));
  assert.deepStrictEqual([c.length, c[0].author, c[0].date, c[0].text], [1, 'Sam', '2026-01-03', 'Is this still right for rev C?']);
  assert.strictEqual(headingStyles(z.xml('word/styles.xml')).get('Heading1'), 1);
  assert.ok(hasChanges(z.text('word/document.xml')) && !hasChanges('<w:insideH w:val="x"/>'));
  assert.strictEqual(styleClass('List Bullet.2'), 'docx_list-bullet-2');
  const chart = '<w:drawing><wp:inline><wp:extent cx="100" cy="50"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="x" r:id="rId7"/></a:graphicData></a:graphic></wp:inline></w:drawing>';
  const r = rewritePart(chart);
  assert.deepStrictEqual([...r.charts], [['rId7', { cx: 100, cy: 50 }]]);
  assert.match(r.text, /r:embed="rId7"/);
});

test('XML: a tag end is found in linear time, and ">" may stand in an attribute', async () => {
  const { parseXml, find } = await import('../public/viewers/xml.js');
  assert.strictEqual(find(parseXml('<a k="x > y" j=\'">\'><b/></a>'), 'a').attrs.k, 'x > y');
  assert.strictEqual(find(parseXml('<a>&constructor;</a>'), 'a').text, '&constructor;');
  const t = Date.now();
  parseXml(`<a k="${'>'.repeat(2e6)}"/>`);
  assert.ok(Date.now() - t < 2000);
});

// A deck's zip with some parts edited, stored without compression
async function edited(name, edit) {
  const { unzipSync, zipSync } = await import('../public/vendor/fflate/fflate.js');
  const parts = unzipSync(new Uint8Array(fx(name)));
  for (const k of Object.keys(parts)) if (/\.xml$/.test(k)) { const s = Buffer.from(parts[k]).toString(), e = edit(k, s); if (e !== s) parts[k] = new Uint8Array(Buffer.from(e)); }
  return Buffer.from(zipSync(parts, { level: 0 }));
}

test('slides made to hurt: endless numbers, sizes and counts', async () => {
  const { openDeck, autoNumber } = await import('../public/viewers/pptx-parse.js');
  assert.deepStrictEqual([autoNumber(4, 'romanUcPeriod'), autoNumber(28, 'alphaLcParenR')], ['IV.', 'ab)']);
  assert.ok(autoNumber(1e12, 'romanLcPeriod').length < 60);
  assert.strictEqual(autoNumber(NaN, 'arabicPeriod'), '1.');
  const buf = await edited('review.pptx', (k, s) => {
    if (k === 'ppt/presentation.xml') return s.replace(/<p:sldSz[^>]*>/, '<p:sldSz cx="999999999999" cy="-5"/>');
    if (/charts\/chart[^/]*\.xml$/.test(k)) return s.replace(/<c:ptCount val="\d+"\/>/g, '<c:ptCount val="-4"/>').replace(/<c:pt idx="1">/g, '<c:pt idx="1.5">');
    return s;
  });
  const d = openDeck(buf, presets());
  assert.ok(d.width >= 72 && d.width <= 4032 && d.height >= 72 && d.height <= 4032, `${d.width}x${d.height}`);
  assert.match(JSON.stringify(d.slide(2).nodes), /Rev C/);
});

test('a damaged part gives a sentence, not a message of the zip library', async () => {
  const { openZip } = await import('../public/viewers/ooxml.js');
  const buf = Buffer.from(fx('report.docx')), at = buf.indexOf('word/document.xml');
  buf.fill(0xff, at + 40, at + 200);
  assert.throws(() => openZip(buf, 'Word document').bytes('word/document.xml'), /damaged/);
});

test('Word: drawings without an end take no time; moved text counts as a change', async () => {
  const { rewritePart, hasChanges, usualWidth } = await import('../public/viewers/doc-parse.js');
  const bad = `<x a="http://schemas.openxmlformats.org/drawingml/2006/chart"/>${'<wp:inline>'.repeat(100000)}`;
  const t = Date.now();
  assert.strictEqual(rewritePart(bad).text, bad);
  assert.ok(Date.now() - t < 2000);
  assert.ok(hasChanges('<w:moveTo w:id="1">'));
  assert.deepStrictEqual([usualWidth([816, 816, 1056]), usualWidth([1056, 816])], [816, 816]);
});
