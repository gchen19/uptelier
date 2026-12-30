#!/usr/bin/env node
// Draw the app's icons from the SVGs in brand/ using Playwright (already a
// dev dep — avoids adding ImageMagick or sharp just for this).
//
// Outputs to public/icons/:
//   icon-180.png            — iOS apple-touch-icon (square: iOS rounds it)
//   icon-192.png            — Android install + manifest "any"
//   icon-512.png            — Splash / high-DPI
//   icon-512-maskable.png   — Android adaptive (drawn inside the safe zone)
//   favicon.svg, -32, -16   — the browser tab, a drawing of its own
//   badge-96.png            — Android notification badge (white, transparent)
// and public/favicon.ico and brand/social-preview.png. All but the last three
// once more in public/icons/<color>/ for each color a computer can be given
// (lib/icon-color.js).
//
// Re-run when the design changes. Output is committed so end-users don't
// need Playwright to install the app.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { COLORS, DEFAULT } = require('../lib/icon-color');

const ROOT = path.join(__dirname, '..');
const BRAND = path.join(ROOT, 'brand');
const ICONS = path.join(ROOT, 'public', 'icons');

// [source in brand/, width, height, output]
const PNGS = [
  ['icon-square', 180, 180, path.join(ICONS, 'icon-180.png')],
  ['icon', 192, 192, path.join(ICONS, 'icon-192.png')],
  ['icon', 512, 512, path.join(ICONS, 'icon-512.png')],
  ['icon-maskable', 512, 512, path.join(ICONS, 'icon-512-maskable.png')],
  ['tab', 32, 32, path.join(ICONS, 'favicon-32.png')],
  ['tab', 16, 16, path.join(ICONS, 'favicon-16.png')],
  ['one-color', 96, 96, path.join(ICONS, 'badge-96.png')],
  ['social-preview', 1280, 640, path.join(BRAND, 'social-preview.png')],
];

// A drawing in brand/, which has the default's colors, in those of another.
function drawing(name, color = DEFAULT) {
  // In one go: Blueprint's U is the color of the default's sheet.
  return fs.readFileSync(path.join(BRAND, `${name}.svg`), 'utf8')
    .replace(new RegExp(`${DEFAULT.icon}|${DEFAULT.sheet}`, 'g'), (c) => (c === DEFAULT.icon ? color.icon : color.sheet));
}

async function render(page, name, width, height, color) {
  const svg = drawing(name, color);
  await page.setViewportSize({ width, height });
  await page.setContent(`<!DOCTYPE html><style>html, body { margin: 0; background: transparent; }
    body > svg { display: block; width: ${width}px; height: ${height}px; }</style>${svg}`, { waitUntil: 'load' });
  // omitBackground: what a drawing leaves empty stays transparent.
  return page.screenshot({ type: 'png', omitBackground: true, clip: { x: 0, y: 0, width, height } });
}

// An .ico is a directory of images, which may be PNGs as they are.
function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2); // an icon, not a cursor
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, png }, i) => {
    const at = 6 + 16 * i;
    head.writeUInt8(size, at);
    head.writeUInt8(size, at + 1);
    head.writeUInt16LE(1, at + 4); // planes
    head.writeUInt16LE(32, at + 6); // bits per pixel
    head.writeUInt32LE(png.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.png)]);
}

function write(file, buf) {
  fs.writeFileSync(file, buf);
  console.log(`  wrote ${path.relative(process.cwd(), file)} (${buf.length} bytes)`);
}

async function main() {
  fs.mkdirSync(ICONS, { recursive: true });
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    for (const [name, width, height, out] of PNGS) write(out, await render(page, name, width, height));
    const sizes = [];
    for (const size of [16, 32, 48]) sizes.push({ size, png: await render(page, 'tab', size, size) });
    write(path.join(ROOT, 'public', 'favicon.ico'), ico(sizes));
    write(path.join(ICONS, 'favicon.svg'), drawing('tab'));
    for (const color of COLORS.filter((c) => c !== DEFAULT)) {
      const dir = path.join(ICONS, color.id);
      fs.mkdirSync(dir, { recursive: true });
      write(path.join(dir, 'favicon.svg'), drawing('tab', color));
      for (const [name, width, height, out] of PNGS) {
        if (/^(icon|favicon)/.test(path.basename(out))) write(path.join(dir, path.basename(out)), await render(page, name, width, height, color));
      }
    }
  } finally {
    await browser.close();
  }
  console.log('done.');
}

main().catch((e) => { console.error(e); process.exit(1); });
