// The little the SVG viewer needs from the text itself. Pure.
//   prepareSvg(text) -> { text, width, height, label }
// Browsers disagree about SVGs without a size (300x150, 0x0, 100%), so the root
// element always gets one in pixels, from its own size or its viewBox.
const PX = { '': 1, px: 1, pt: 96 / 72, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, q: 96 / 101.6, em: 16, rem: 16, ex: 8 };
const len = (v) => {
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z]*)\s*$/i.exec(v || '');
  if (!m || !(m[2].toLowerCase() in PX)) return null;
  const n = Number(m[1]) * PX[m[2].toLowerCase()];
  return Number.isFinite(n) && n > 0 ? n : null;
};

// Offsets of the root <svg …> tag, skipping comments, the doctype and entities.
export function rootTag(text) {
  let i = 0;
  while ((i = text.indexOf('<', i)) >= 0) {
    if (text.startsWith('<!--', i)) { i = text.indexOf('-->', i); if (i < 0) return null; i += 3; continue; }
    if (text[i + 1] === '?') { i = text.indexOf('?>', i); if (i < 0) return null; continue; }
    if (text[i + 1] === '!') { // DOCTYPE, maybe with an internal subset in [ ]
      const br = text.indexOf('[', i), gt = text.indexOf('>', i);
      i = br >= 0 && br < gt ? text.indexOf(']', br) : gt;
      if (i < 0) return null;
      continue;
    }
    const m = /^<(?:[\w.-]+:)?svg(?=[\s/>])/.exec(text.slice(i, i + 80));
    if (!m) return null;
    let q = null, j = i + m[0].length;
    for (; j < text.length; j++) { const c = text[j]; if (q) { if (c === q) q = null; } else if (c === '"' || c === '\'') q = c; else if (c === '>') break; }
    return j < text.length ? { start: i, name: m[0].length, end: j } : null;
  }
  return null;
}

export function prepareSvg(input) {
  const text = input.replace(/^\ufeff/, '');
  const r = rootTag(text);
  if (!r) return null;
  let tag = text.slice(r.start + r.name, r.end);
  const attrs = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*("[^"]*"|'[^']*')/g)) attrs[m[1]] = m[2].slice(1, -1);
  const vb = (attrs.viewBox || '').trim().split(/[\s,]+/).map(Number);
  const box = vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0 ? vb : null;
  let w = len(attrs.width), h = len(attrs.height);
  if (box) { if (w && !h) h = (w * box[3]) / box[2]; else if (h && !w) w = (h * box[2]) / box[3]; else if (!w) { w = box[2]; h = box[3]; } }
  w = w || 300; h = h || (attrs.width || attrs.height ? w : 150);
  // Keep the shape but stay within what a canvas draws well.
  const k = Math.max(w, h) < 200 ? 200 / Math.max(w, h) : Math.max(w, h) > 20000 ? 20000 / Math.max(w, h) : 1;
  const label = attrs.width && attrs.height && !/%/.test(attrs.width + attrs.height) ? `${attrs.width} × ${attrs.height}` : box ? `${+box[2].toPrecision(6)} × ${+box[3].toPrecision(6)}` : 'no size given';
  tag = tag.replace(/\s(width|height)\s*=\s*("[^"]*"|'[^']*')/g, '');
  const selfClosed = /\/\s*$/.test(tag);
  if (selfClosed) tag = tag.replace(/\/\s*$/, '');
  let extra = ` width="${w * k}" height="${h * k}"`;
  if (!box) extra += ` viewBox="0 0 ${w} ${h}"`;
  const prefix = /^<([\w.-]+):svg/.exec(text.slice(r.start, r.start + 80));
  if (!prefix && !attrs.xmlns) extra += ' xmlns="http://www.w3.org/2000/svg"'; // or <img> refuses it
  if (!attrs['xmlns:xlink'] && /xlink:/.test(text)) extra += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
  return { text: `${text.slice(0, r.start + r.name)}${tag}${extra}${selfClosed ? '/' : ''}${text.slice(r.end)}`, width: w * k, height: h * k, label };
}
