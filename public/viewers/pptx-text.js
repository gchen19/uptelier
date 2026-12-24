// Text layout for slides on a canvas: line breaking, bullets, tabs, spacing.
// Everything is in points; the caller has already scaled the context.

const SERIF = /georgia|cambria|times|garamond|palatino|book antiqua|baskerville|didot|bodoni|constantia|century|serif(?!.*sans)|merriweather|playfair|lora/i;
const MONO = /consol|courier|mono|menlo|monaco|code/i;
// How wide the fallback sets text compared with the font the deck asks for.
// Phones have none of the Office fonts; without this, lines that fit in
// PowerPoint wrap differently here and spill out of their boxes.
const NARROW = { calibri: 0.9, 'calibri light': 0.9, candara: 0.95, corbel: 0.93, cambria: 0.97, garamond: 0.88, 'gill sans mt': 0.92, 'arial narrow': 0.82, 'franklin gothic book': 0.95, 'tw cen mt': 0.88, 'segoe ui': 0.98, aptos: 0.97, 'aptos display': 0.93 };
const METRIC = { calibri: 'Carlito', cambria: 'Caladea', arial: 'Liberation Sans', 'times new roman': 'Liberation Serif', 'courier new': 'Liberation Mono' };
const fonts = new Map();

function resolve(g, name) {
  const key = (name || 'Calibri').toLowerCase();
  if (fonts.has(key)) return fonts.get(key);
  // Names come from the file; a canvas font string takes a quoted family.
  const clean = (name || 'Calibri').replace(/["\\;{}\n]/g, '').slice(0, 80);
  const generic = MONO.test(clean) ? 'ui-monospace, Menlo, Consolas, monospace' : SERIF.test(clean) ? 'Georgia, "Times New Roman", serif' : '"Helvetica Neue", Helvetica, Arial, sans-serif';
  const probe = (f, base) => { g.font = `40px ${f}${base}`; return g.measureText('mmMwWiIlLgq0123').width; };
  g.save();
  const has = (f) => ['monospace', 'serif'].some((b) => probe(`"${f}", `, b) !== probe('', b));
  let family = `"${clean}", ${generic}`, k = 1;
  if (!has(clean)) {
    const alt = METRIC[key];
    if (alt && has(alt)) family = `"${alt}", ${generic}`;
    else k = NARROW[key] || 1;
  }
  g.restore();
  const out = { family, k };
  fonts.set(key, out);
  return out;
}

function style(g, r, scale) {
  const f = resolve(g, r.font);
  const size = Math.max(1, r.size * scale * (r.base ? 0.66 : 1));
  return { font: `${r.i ? 'italic ' : ''}${r.b ? '700 ' : '400 '}${size}px ${f.family}`, size, k: f.k };
}

const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef]/;

// -> { lines: [{ segs: [{ t, x, w, r, st }], y (baseline), top, h }], height, width }
export function layoutText(g, body, width) {
  const scale = body.scale;
  const lines = [];
  let y = 0, maxW = 0;
  g.save();
  body.paras.forEach((p, pi) => {
    const avail = Math.max(4, width - p.marL - p.marR);
    const firstSize = p.runs[0].size * scale;
    const gap = (s) => (s.pts !== undefined ? s.pts * scale : s.pct * firstSize * 1.2);
    if (pi) y += gap(p.bef);
    const items = tokens(p);
    let line = [], x = p.indent, first = true;
    const start = () => (first && !p.bu ? p.indent : 0);
    x = start();
    const flush = (soft) => {
      let size = 0;
      for (const s of line) size = Math.max(size, s.st.size / (s.r.base ? 0.66 : 1));
      if (!size) size = (line.r || p.runs[0]).size * scale;
      while (soft && line.length && line[line.length - 1].t === ' ') { x -= line[line.length - 1].w; line.pop(); }
      const natural = size * 1.2;
      const k = p.ln.pct !== undefined ? Math.max(0.1, p.ln.pct - body.lnReduce) : 0;
      const h = k ? natural * k : p.ln.pts;
      const base = y + h - size * 0.25 * (k ? Math.max(k, 1) ** 0.5 : 1);
      const free = avail - x;
      let shift = 0;
      if (Number.isFinite(width)) {
        if (p.align === 'ctr') shift = free / 2; else if (p.align === 'r') shift = free;
        else if ((p.align === 'just' || p.align === 'dist') && soft && free > 0) {
          const sp = line.filter((s) => s.t === ' ').length;
          if (sp) { let add = 0; for (const s of line) { s.x += add; if (s.t === ' ') add += free / sp; } }
        }
      }
      const out = { segs: merge(line).map((s) => ({ ...s, x: s.x + p.marL + shift })), y: base, top: y, h, w: x };
      if (first && p.bu) {
        const bs = style(g, { ...p.runs[0], size: p.bu.size, font: p.bu.font, base: 0 }, scale);
        out.bullet = { t: p.bu.ch, x: p.marL + p.indent + shift, font: symbolFont(p.bu.font) ? bs.font.replace(/"[^"]*", /, '') : bs.font, color: p.bu.color, size: bs.size };
        out.bullet.t = symbolFont(p.bu.font) ? wingding(p.bu.ch) : p.bu.ch;
      }
      lines.push(out);
      maxW = Math.max(maxW, x + p.marL + p.marR);
      y += h;
      first = false;
      line = []; x = 0;
    };
    for (const it of items) {
      const r = it.r;
      if (it.br) { line.r = r; flush(false); x = 0; continue; }
      const st = style(g, r, scale);
      g.font = st.font;
      const measure = (t) => g.measureText(t).width * st.k + (r.spc ? r.spc * scale * t.length : 0);
      if (it.t === '\t') {
        const at = p.marL + x;
        const stop = (p.tabs || []).find((t) => t.pos > at + 0.5);
        const to = stop ? stop.pos : (Math.floor(at / p.tab + 1e-6) + 1) * p.tab;
        line.push({ t: ' ', x, w: to - at, r, st, tab: true });
        x = to - p.marL;
        continue;
      }
      let t = it.t, w = measure(t);
      if (x + w > avail + 0.05 && t !== ' ' && line.some((s) => s.t !== ' ')) {
        // Words may be split over several runs ("bold"+"er"): move the whole word.
        let cut = line.length;
        if (it.glue) while (cut > 0 && line[cut - 1].t !== ' ' && !line[cut - 1].tab) cut--;
        const carry = cut > 0 ? line.splice(cut) : [];
        if (carry.length) x = carry[0].x;
        flush(true);
        for (const c of carry) { c.x = x; x += c.w; line.push(c); }
      }
      while (x + w > avail + 0.05 && t.length > 1 && t !== ' ') { // a word wider than the box
        let n = t.length;
        let lo = 1, hi = t.length - 1;
        while (lo < hi) { const m = (lo + hi + 1) >> 1; if (x + measure(t.slice(0, m)) <= avail) lo = m; else hi = m - 1; }
        n = lo;
        line.push({ t: t.slice(0, n), x, w: measure(t.slice(0, n)), r, st });
        x += measure(t.slice(0, n));
        flush(true);
        t = t.slice(n); w = measure(t);
      }
      line.push({ t, x, w, r, st });
      x += w;
    }
    flush(false);
    if (pi < body.paras.length - 1) y += gap(p.aft);
  });
  g.restore();
  return { lines, height: y, width: maxW };
}

function tokens(p) {
  const out = [];
  let prevWord = false;
  for (const r of p.runs) {
    let t = r.t;
    if (r.cap === 'all' || r.cap === 'small') t = t.toUpperCase();
    if (r.cap === 'small') r.size *= 0.85, r.cap = 'all';
    for (const m of t.match(/\n|\v|\t| |[^\s]+|[^\S \n\t\v]+/g) || []) {
      if (m === '\n' || m === '\v') { out.push({ br: true, r }); prevWord = false; } else if (m === ' ' || m === '\t') { out.push({ t: m, r }); prevWord = false; } else if (CJK.test(m)) {
        for (const c of m) out.push({ t: c, r });
        prevWord = false;
      } else {
        // A line may also break after a hyphen or a slash inside a word.
        for (const q of m.match(/[^-/\u2013\u2014]*[-/\u2013\u2014]+|[^-/\u2013\u2014]+$/g) || [m]) { out.push({ t: q, r, glue: prevWord }); prevWord = !/[-/\u2013\u2014]$/.test(q); }
      }
    }
  }
  return out;
}
// Neighbouring pieces of one run draw as one string: better kerning, fewer calls.
function merge(line) {
  const out = [];
  for (const s of line) {
    const l = out[out.length - 1];
    if (l && l.r === s.r && !l.tab && !s.tab && Math.abs(l.x + l.w - s.x) < 0.01 && !s.r.spc) { l.t += s.t; l.w += s.w; } else out.push({ ...s });
  }
  return out;
}
const symbolFont = (f) => /wingdings|symbol|webdings/i.test(f || '');
const WING = { '§': '▪', 'ü': '✓', 'Ø': '➢', 'q': '❑', 'v': '❖', 'n': '■', 'l': '●', 'à': '→', '·': '•', 'o': '○', 'u': '◆', 'û': '✗', 'ý': '☒', 'þ': '☑', '¨': '□' };
const wingding = (c) => { const k = c.charCodeAt(0) >= 0xf000 ? String.fromCharCode(c.charCodeAt(0) - 0xf000) : c; return WING[k] || '•'; };

// Draw a laid-out text with its top-left at (x, y).
export function paintText(g, lay, x, y, links) {
  g.textBaseline = 'alphabetic';
  g.textAlign = 'left';
  for (const l of lay.lines) {
    if (l.bullet) { g.font = l.bullet.font; g.fillStyle = l.bullet.color; g.fillText(l.bullet.t, x + l.bullet.x, y + l.y); }
    for (const s of l.segs) {
      const sx = x + s.x;
      const by = y + l.y - (s.r.base ? s.r.base * s.r.size : 0);
      if (s.r.hl) { g.fillStyle = s.r.hl; g.fillRect(sx, y + l.top, s.w, l.h); }
      if (links && s.r.href) links.push({ x: sx, y: y + l.top, w: s.w, h: l.h, href: s.r.href });
      if (!s.t.trim() && !s.r.u) continue;
      g.fillStyle = s.r.color || '#000';
      g.font = s.st.font;
      if (s.r.spc) { let cx = sx; for (const c of s.t) { put(g, c, cx, by, s.st.k); cx += g.measureText(c).width * s.st.k + s.r.spc; } } else put(g, s.t, sx, by, s.st.k);
      const lw = Math.max(0.5, s.st.size * 0.06);
      if (s.r.u) g.fillRect(sx, by + s.st.size * 0.1, s.w, lw);
      if (s.r.s) g.fillRect(sx, by - s.st.size * 0.28, s.w, lw);
    }
  }
}
function put(g, t, x, y, k) {
  if (k === 1) { g.fillText(t, x, y); return; }
  g.save(); g.translate(x, y); g.scale(k, 1); g.fillText(t, 0, 0); g.restore();
}
export function simpleFont(g, name, size, { bold = false, italic = false } = {}) { return style(g, { font: name, size, b: bold, i: italic }, 1).font; }
