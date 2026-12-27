// The little the SVG viewer needs from the text itself. Pure.
//   prepareSvg(text) -> { text, width, height, label }
//   repeatsTooMuch(text) -> would the browser draw millions of parts?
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

// Twelve groups that each <use> the one before six times are 1.5 KB of text and
// two billion rectangles: the page would stand still for good. Counts what is
// drawn with every reference followed. It knows the usual ways, not all there
// are: a filter can be as slow. The page is stuck then, nothing else.
const MOST_PARTS = 5e6;
export function repeatsTooMuch(text) {
  // Entities of the file's own: only plain text, a namespace say, and not much.
  const named = new Map();
  for (const m of text.matchAll(/<!ENTITY\s+([\w:.-]+)\s+(?:"([^"]*)"|'([^']*)')/g)) named.set(m[1], m[2] === undefined ? m[3] : m[2]);
  if ([...named.values()].some((v) => /[<&]/.test(v))) return true;
  if (named.size) { let n = 0; for (const m of text.matchAll(/&([\w:.-]+);/g)) if ((n += (named.get(m[1]) || '').length) > 1e7) return true; }
  if (!/<(?:[\w.-]+:)?use[\s/>]/.test(text) && !/url\(/.test(text)) return false;
  const decode = (s) => (s.includes('&') ? s.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|([\w:.-]+));/gi, (all, x, d, n) => {
    if (n) return named.has(n) ? named.get(n) : all;
    const c = x ? parseInt(x, 16) : Number(d);
    return c <= 0x10ffff ? String.fromCodePoint(c) : '';
  }) : s);
  const css = []; // { on: ".class", "#id", "tag" or "*", ids }
  const by = { '.': new Map(), '#': new Map(), t: new Map() };
  const all = [];
  const put = (map, k, g) => { if (map.has(k)) map.get(k).push(g); else map.set(k, [g]); };
  const groups = new Map(), whole = { n: 0, refs: [] }; // id -> what is inside it
  const open = [whole];
  for (let i = 0; (i = text.indexOf('<', i)) >= 0;) {
    if (text.startsWith('<!--', i)) { i = text.indexOf('-->', i); if (i < 0) return false; continue; }
    if (text.startsWith('<![CDATA[', i)) { i = text.indexOf(']]>', i); if (i < 0) return false; continue; }
    if (text[i + 1] === '?') { i = text.indexOf('?>', i); if (i < 0) return false; continue; }
    // To the end of the tag, over ">" in quotes. Without one it is no XML, and
    // the browser refuses it.
    let j = i + 1;
    for (;;) {
      const c = text[j];
      if (c === undefined) return false;
      if (c === '>') break;
      if (c === '"' || c === '\'') { j = text.indexOf(c, j + 1); if (j < 0) return false; }
      j++;
    }
    const tag = decode(text.slice(i, j));
    i = j;
    if (tag[1] === '/') { if (open.length > 1) open.pop(); continue; }
    const name = /^<([\w:.-]+)/.exec(tag);
    if (!name) continue;
    const id = /\sid\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
    const g = { n: 1, refs: [], times: 1 };
    // A marker is drawn at every point of the line.
    const line = /\s(?:d|points)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
    if (line) g.times = Math.max(1, ((line[1] || line[2] || '').match(/[\d.]+/g) || []).length / 2);
    if (/(?:^|:)style$/.test(name[1])) {
      const end = text.indexOf('</', i);
      for (const r of decode(text.slice(i, end < 0 ? text.length : end)).matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
        const ids = [...r[2].matchAll(/url\(\s*["']?#([^"')]+)/g)].map((u) => u[1].trim());
        if (ids.length) for (const s of r[1].split(',')) { const last = /(?:^|[\s>+~])([.#]?[\w-]+)$/.exec(s.trim()); css.push({ on: last ? last[1] : '*', ids }); }
      }
    }
    all.push(g);
    put(by.t, name[1].replace(/^.*:/, ''), g);
    if (id) put(by['#'], id[1] === undefined ? id[2] : id[1], g);
    const cls = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
    if (cls) for (const c of (cls[1] || cls[2] || '').split(/\s+/)) put(by['.'], c, g);
    if (id) groups.set(id[1] === undefined ? id[2] : id[1], g);
    open[open.length - 1].refs.push(g);
    const href = /(?:^|:)use$/.test(name[1]) && /\s(?:xlink:)?href\s*=\s*["']\s*#([^"']*)/.exec(tag);
    if (href) g.refs.push(href[1].trim());
    for (const u of tag.matchAll(/url\(\s*["']?#([^"')]+)/g)) g.refs.push(u[1].trim());
    if (!tag.endsWith('/')) open.push(g);
  }
  for (const { on, ids } of css) {
    const hit = on === '*' ? all : on[0] === '.' || on[0] === '#' ? by[on[0]].get(on.slice(1)) : by.t.get(on);
    for (const g of hit || []) g.refs.push(...ids);
  }
  // Without recursion: a file can be nested deeper than the stack.
  const total = new Map(), busy = new Set(), todo = [whole];
  while (todo.length) {
    const g = todo[todo.length - 1];
    if (total.has(g)) { todo.pop(); continue; }
    const parts = g.refs.map((r) => (typeof r === 'string' ? groups.get(r) : r)).filter(Boolean);
    const times = g.times || 1;
    if (!busy.has(g)) {
      busy.add(g);
      let wait = false;
      for (const p of parts) if (!total.has(p) && !busy.has(p)) { todo.push(p); wait = true; }
      if (wait) continue;
    }
    const n = parts.reduce((a, p) => a + (total.get(p) || 0) * times, g.n); // in a circle: the browser refuses those
    if (n > MOST_PARTS) return true;
    total.set(g, n);
    todo.pop();
  }
  return false;
}

export function prepareSvg(input) {
  const text = input.replace(/^\ufeff/, '');
  const r = rootTag(text);
  if (!r || r.end - r.start > 1e5) return null; // no drawing has that many attributes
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
