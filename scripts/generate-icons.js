#!/usr/bin/env node
// Generate placeholder PWA icons for hearthbay using Playwright (already a
// dev dep — avoids adding ImageMagick or sharp just for this).
//
// Outputs to public/icons/:
//   icon-180.png            — iOS apple-touch-icon
//   icon-192.png            — Android install + manifest "any"
//   icon-512.png            — Splash / high-DPI
//   icon-512-maskable.png   — Android adaptive (glyph inset to ~60% safe zone)
//
// Re-run when the design changes. Output is committed so end-users don't
// need Playwright to install hearthbay.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, '..', 'public', 'icons');

// Match --accent-hub from public/style.css. Solid color background + white
// "H" glyph. Maskable variant scales the glyph down so Android's circle /
// squircle mask doesn't clip it.
const BG = '#4a9eff';
const FG = '#ffffff';

function templateHTML({ size, glyphScale }) {
  // glyphScale: fraction of `size` used for the glyph height. 0.7 for normal,
  // 0.45 for maskable (so the visible area after masking still fits).
  const fontSize = Math.round(size * glyphScale);
  return `<!DOCTYPE html><html><head><style>
    html, body { margin: 0; padding: 0; background: ${BG}; }
    .icon {
      width: ${size}px;
      height: ${size}px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: ${FG};
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      font-weight: 800;
      font-size: ${fontSize}px;
      line-height: 1;
      letter-spacing: -0.04em;
    }
  </style></head><body><div class="icon">H</div></body></html>`;
}

async function renderIcon(page, { size, glyphScale, outPath }) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(templateHTML({ size, glyphScale }), { waitUntil: 'load' });
  // omitBackground: false keeps the solid color; clip to exact size in case
  // setViewportSize leaves stray scrollbar pixels.
  const buf = await page.screenshot({
    type: 'png',
    clip: { x: 0, y: 0, width: size, height: size },
  });
  fs.writeFileSync(outPath, buf);
  console.log(`  wrote ${path.relative(process.cwd(), outPath)} (${buf.length} bytes)`);
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ deviceScaleFactor: 1 });
  const page = await ctx.newPage();

  await renderIcon(page, { size: 180, glyphScale: 0.7, outPath: path.join(OUT_DIR, 'icon-180.png') });
  await renderIcon(page, { size: 192, glyphScale: 0.7, outPath: path.join(OUT_DIR, 'icon-192.png') });
  await renderIcon(page, { size: 512, glyphScale: 0.7, outPath: path.join(OUT_DIR, 'icon-512.png') });
  // Maskable: Android masks crop ~10% off each edge. Drop the glyph to ~45%
  // so it survives the most aggressive (circle) mask.
  await renderIcon(page, { size: 512, glyphScale: 0.45, outPath: path.join(OUT_DIR, 'icon-512-maskable.png') });

  await browser.close();
  console.log('done.');
}

main().catch((e) => { console.error(e); process.exit(1); });
