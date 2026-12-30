'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { COLORS, DEFAULT, createIconColor } = require('./icon-color');
const { createPage } = require('./page');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const MANIFEST = path.join(PUBLIC, 'manifest.webmanifest');
function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-icon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const iconsIn = (text) => [...text.matchAll(/"(\/icons\/[^"]+)"/g)].map((m) => m[1]);

test('a color is kept for the computer, and a broken file or an unknown color is the default', (t) => {
  const dir = path.join(folder(t), 'not', 'there', 'yet');
  const ic = createIconColor(dir);
  assert.strictEqual(ic.get(), DEFAULT);
  ic.set('plum');
  assert.strictEqual(createIconColor(dir).get().id, 'plum');
  assert.strictEqual(ic.path('icon-192.png'), '/icons/plum/icon-192.png');
  for (const bad of ['mauve', '', undefined, '../plum', '__proto__']) assert.throws(() => ic.set(bad), { status: 400 });
  assert.strictEqual(ic.get().id, 'plum');
  for (const text of ['{', 'null', '{"color":"mauve"}']) {
    fs.writeFileSync(path.join(dir, 'icon-color.json'), text);
    assert.strictEqual(ic.get(), DEFAULT, text);
  }
});

test('every icon the page and the manifest name is there in every color', (t) => {
  const ic = createIconColor(folder(t));
  const page = createPage(PUBLIC, { iconColor: ic });
  for (const c of COLORS) {
    ic.set(c.id);
    const named = [...iconsIn(page.read().html), ...iconsIn(ic.manifest(MANIFEST)), ic.path('icon-192.png')];
    assert.strictEqual(named.length, 8, named.join());
    for (const url of named) {
      assert.strictEqual(url.startsWith(`/icons/${c.id}/`), c !== DEFAULT, url);
      assert.ok(fs.existsSync(path.join(PUBLIC, url)), url);
    }
    JSON.parse(ic.manifest(MANIFEST));
    if (c.dark) assert.ok(page.read().html.includes(`<svg class="header-mark" style="--mark:${c.icon};--mark-dark:${c.dark}"`));
    const svg = fs.readFileSync(path.join(PUBLIC, path.dirname(ic.path('x')), 'favicon.svg'), 'utf8');
    assert.ok(svg.includes(c.icon) && svg.includes(c.sheet), `${c.id}: run scripts/generate-icons.js`);
  }
});

test('another color changes what the browser is sent, but is no new version of the page', (t) => {
  const ic = createIconColor(folder(t));
  const page = createPage(PUBLIC, { iconColor: ic });
  const one = page.read();
  ic.set('teal');
  const two = page.read();
  assert.notStrictEqual(two.tag, one.tag);
  assert.strictEqual(two.version, one.version);
  assert.ok(two.html.includes(`<meta name="uptelier-page" content="${one.version}">`));
});
