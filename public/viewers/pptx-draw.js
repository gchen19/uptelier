// Paints a slide from pptx-parse.js on a canvas. Drawing instead of building
// HTML keeps a deck's content inert, zooms sharply, and gives thumbnails and
// "Ask" pictures for free.
//
//   drawSlide(g, slide, { width, height, image(part), px, links })
//   g is scaled so that one unit is one point; px = device pixels per point.
import { layoutText, paintText, simpleFont } from './pptx-text.js';
import { drawChart, dashFor } from './chart-draw.js';

// Every media part a slide needs, so they can be decoded before drawing.
export function slideImages(slide) {
  const out = new Set();
  const fill = (f) => { if (f && f.t === 'img') { const p = f.svg || f.part; if (p) out.add(p); if (f.part) out.add(f.part); } };
  const walk = (nodes) => { for (const n of nodes) { fill(n.fill); fill(n.img); if (n.chart) fill(n.chart.bg); if (n.kids) walk(n.kids); if (n.rows) for (const r of n.rows) for (const c of r.cells) if (c) fill(c.fill); } };
  fill(slide.bg);
  walk(slide.nodes);
  return [...out];
}

export function drawSlide(g, slide, o) {
  g.save();
  g.fillStyle = '#fff';
  g.fillRect(0, 0, o.width, o.height);
  g.beginPath(); g.rect(0, 0, o.width, o.height); g.clip();
  if (slide.bg && slide.bg.t !== 'none') { g.beginPath(); g.rect(0, 0, o.width, o.height); fillPath(g, slide.bg, o.width, o.height, o); }
  for (const n of slide.nodes) node(g, n, o);
  g.restore();
}

function node(g, n, o) {
  const b = n.box;
  g.save();
  try {
    if (n.k === 'group') {
      place(g, b);
      g.translate(-b.x, -b.y);
      for (const k of n.kids) node(g, k, { ...o, links: null });
    } else if (n.k === 'table') table(g, n, o);
    else if (n.k === 'chart') {
      g.translate(b.x, b.y);
      drawChart(g, n.chart, b.w, b.h, n.scheme, (f, w, h) => fillPath(g, f, w, h, o));
    } else if (n.k === 'missing') missing(g, b, n.label);
    else shape(g, n, o);
  } catch (e) {
    console.warn('slide shape', n.name || n.k, e); // one odd shape must not cost the slide
  } finally { g.restore(); }
}

function place(g, b) {
  g.translate(b.x + b.w / 2, b.y + b.h / 2);
  if (b.rot) g.rotate((b.rot * Math.PI) / 180);
  if (b.fh || b.fv) g.scale(b.fh ? -1 : 1, b.fv ? -1 : 1);
  g.translate(-b.w / 2, -b.h / 2);
}
function build(cmds) {
  const p = new Path2D();
  for (const c of cmds) {
    if (c[0] === 'M') p.moveTo(c[1], c[2]);
    else if (c[0] === 'L') p.lineTo(c[1], c[2]);
    else if (c[0] === 'C') p.bezierCurveTo(c[1], c[2], c[3], c[4], c[5], c[6]);
    else if (c[0] === 'Q') p.quadraticCurveTo(c[1], c[2], c[3], c[4]);
    else p.closePath();
  }
  return p;
}
const SHADE = { lighten: 'rgba(255,255,255,0.4)', lightenLess: 'rgba(255,255,255,0.2)', darken: 'rgba(0,0,0,0.4)', darkenLess: 'rgba(0,0,0,0.2)' };

function shape(g, n, o) {
  const b = n.box;
  g.save();
  place(g, b);
  if (!n.p2d) n.p2d = n.paths.map((p) => build(p.cmds));
  const shadow = (on) => {
    if (n.shadow && on) { g.shadowColor = n.shadow.c; g.shadowBlur = n.shadow.blur * o.px * 0.9; g.shadowOffsetX = n.shadow.x * o.px; g.shadowOffsetY = n.shadow.y * o.px; } else g.shadowColor = 'transparent';
  };
  let shaded = false;
  if (n.fill) n.paths.forEach((p, i) => {
    if (p.fill === 'none') return;
    shadow(!shaded); shaded = true;
    fillPath(g, n.fill, b.w, b.h, o, n.p2d[i]);
    shadow(false);
    if (SHADE[p.fill]) { g.fillStyle = SHADE[p.fill]; g.fill(n.p2d[i]); }
  });
  if (n.k === 'pic') {
    const im = image(n.img, o);
    if (im) {
      g.save();
      shadow(true);
      if (n.shadow) { g.fillStyle = '#fff'; g.fill(n.p2d[0]); shadow(false); }
      g.clip(n.p2d[0]);
      g.globalAlpha = n.img.alpha;
      paintImage(g, im, n.img, b.w, b.h);
      g.restore();
      if (n.media) playBadge(g, b);
    } else missing(g, { x: 0, y: 0, w: b.w, h: b.h }, /\.(emf|wmf)$/i.test(n.img.part || '') ? 'Windows metafile picture (not supported)' : n.alt || 'Picture');
  }
  if (n.line && n.line.w >= 0) {
    const l = n.line, w = Math.max(l.w, 0.35);
    g.strokeStyle = l.c; g.fillStyle = l.c; g.lineWidth = w; g.lineCap = l.cap; g.lineJoin = 'round';
    g.setLineDash(dashFor(l.dash, w));
    if (!shaded && n.k !== 'pic') shadow(true);
    n.paths.forEach((p, i) => {
      if (!p.stroke) return;
      const ends = i === 0 && (l.head || l.tail) ? arrows(p.cmds, l, w) : null;
      g.stroke(ends ? build(ends.cmds) : n.p2d[i]);
      if (ends) { g.setLineDash([]); for (const e of ends.heads) head(g, e, w); g.setLineDash(dashFor(l.dash, w)); }
    });
    g.setLineDash([]);
    shadow(false);
  }
  g.restore();
  if (n.text) {
    g.save();
    // Flipping mirrors the shape, never its words; an upside-down shape turns them.
    place(g, { ...b, fh: false, fv: false, rot: b.rot + (b.fv ? 180 : 0) });
    const r = n.text.rect;
    let rect = { x: r[0], y: r[1], w: r[2] - r[0], h: r[3] - r[1] };
    if (b.fh !== b.fv && (b.fh || b.fv)) rect = { ...rect, x: b.w - r[2] };
    textBox(g, n.text, rect, o, !b.rot && !b.fv ? b : null);
    g.restore();
  }
}

function layoutOf(g, t, w) { if (!t.lay || t.layW !== w) { t.lay = layoutText(g, t, w); t.layW = w; } return t.lay; }

function textBox(g, t, r, o, linkBox) {
  const vert = t.vert === 'vert' || t.vert === 'eaVert' ? 90 : t.vert === 'vert270' ? -90 : 0;
  if (vert || t.rot) {
    g.translate(r.x + r.w / 2, r.y + r.h / 2);
    g.rotate(((vert + t.rot) * Math.PI) / 180);
    r = vert ? { x: -r.h / 2, y: -r.w / 2, w: r.h, h: r.w } : { x: -r.w / 2, y: -r.h / 2, w: r.w, h: r.h };
    linkBox = null;
  }
  const [il, it, ir, ib] = t.ins;
  const iw = Math.max(1, r.w - il - ir), ih = r.h - it - ib;
  const colW = t.cols > 1 ? (iw - t.colGap * (t.cols - 1)) / t.cols : iw;
  const lay = layoutOf(g, t, t.wrap ? colW : 1e6);
  let x = r.x + il, y = r.y + it;
  if (!t.wrap) {
    const al = t.paras[0].align;
    // The unwrapped lines were aligned inside a huge box: bring them back.
    if (!lay.fixed) { lay.fixed = true; const full = 1e6; for (const l of lay.lines) { const al2 = l.segs.length ? Math.min(...l.segs.map((s) => s.x)) : 0; const shift = al2 > full * 0.7 ? full - lay.width : al2 > full * 0.2 ? (full - lay.width) / 2 : 0; for (const s of l.segs) s.x -= shift; if (l.bullet) l.bullet.x -= shift; } }
    if (al === 'ctr' || t.center) x += (iw - lay.width) / 2; else if (al === 'r') x += iw - lay.width;
  } else if (t.center && lay.width < iw && t.paras.every((p) => p.align === 'l')) x += (iw - lay.width) / 2;
  if (t.cols > 1 && lay.height > ih) {
    // Columns: break the lines where the box ends.
    let c = 0, top = 0;
    for (const l of lay.lines) { if (l.top + l.h - top > ih + 0.5 && c < t.cols - 1 && l.top > top) { c++; top = l.top; } paintText(g, { lines: [l] }, x + c * (colW + t.colGap), y - top); }
    return;
  }
  if (t.anchor === 'ctr') y += (ih - lay.height) / 2; else if (t.anchor === 'b') y += ih - lay.height;
  const links = linkBox && o.links ? [] : null;
  paintText(g, lay, x, y, links);
  if (links) for (const l of links) o.links.push({ ...l, x: l.x + linkBox.x, y: l.y + linkBox.y });
}

// --- Fills -----------------------------------------------------------------
function fillPath(g, f, w, h, o, path) {
  const fill = () => (path ? g.fill(path) : g.fill());
  if (f.t === 'solid') { g.fillStyle = f.c; fill(); } else if (f.t === 'grad') { g.fillStyle = gradient(g, f, w, h); fill(); } else if (f.t === 'pat') { g.fillStyle = f.bg; fill(); g.fillStyle = pattern(g, f) || f.fg; fill(); } else if (f.t === 'img') {
    const im = image(f, o);
    if (!im) return;
    g.save();
    if (path) g.clip(path); else g.clip();
    g.globalAlpha = f.alpha;
    paintImage(g, im, f, w, h);
    g.restore();
  }
}
function gradient(g, f, w, h) {
  let q;
  if (f.path) q = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.hypot(w, h) / 2);
  else {
    const a = (f.ang * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    const l = (Math.abs(w * c) + Math.abs(h * s)) / 2;
    q = g.createLinearGradient(w / 2 - c * l, h / 2 - s * l, w / 2 + c * l, h / 2 + s * l);
  }
  for (const [p, c] of f.stops) q.addColorStop(p, c);
  return q;
}
const pats = new Map();
function pattern(g, f) {
  const key = `${f.k}|${f.fg}`;
  if (!pats.has(key)) {
    const c = document.createElement('canvas');
    c.width = c.height = 8;
    const p = c.getContext('2d');
    p.fillStyle = p.strokeStyle = f.fg;
    const pct = /^pct(\d+)/.exec(f.k);
    if (pct) { const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]; for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) if (bayer[(y % 4) * 4 + (x % 4)] < (+pct[1] / 100) * 16) p.fillRect(x, y, 1, 1); } else {
      const k = f.k, lw = /^(dk|wd)/.test(k) ? 3 : 1.5;
      p.lineWidth = lw;
      p.beginPath();
      const both = /cross|grid|plaid|weave|trellis|check|brick|shingle|sphere|div|confetti|zigZag/i.test(k);
      if (/horz/i.test(k) || /grid|plaid|brick|^cross/i.test(k)) { p.moveTo(0, 4); p.lineTo(8, 4); }
      if (/vert/i.test(k) || /grid|plaid|brick|^cross/i.test(k)) { p.moveTo(4, 0); p.lineTo(4, 8); }
      if (/dnDiag/i.test(k) || (both && !/grid|plaid|brick|^cross/i.test(k))) { p.moveTo(-2, -2); p.lineTo(10, 10); p.moveTo(6, -2); p.lineTo(10, 2); p.moveTo(-2, 6); p.lineTo(2, 10); }
      if (/upDiag/i.test(k) || (both && !/grid|plaid|brick|^cross/i.test(k))) { p.moveTo(-2, 10); p.lineTo(10, -2); p.moveTo(-2, 2); p.lineTo(2, -2); p.moveTo(6, 10); p.lineTo(10, 6); }
      p.stroke();
    }
    pats.set(key, c);
  }
  return g.createPattern(pats.get(key), 'repeat');
}
const image = (f, o) => (f && ((f.svg && o.image(f.svg)) || (f.part && o.image(f.part)))) || null;
function paintImage(g, im, f, w, h) {
  const iw = im.naturalWidth || im.width || w, ih = im.naturalHeight || im.height || h;
  if (f.tile) {
    const tw = (iw * 0.75) * f.tile.sx, th = (ih * 0.75) * f.tile.sy;
    if (tw > 2 && th > 2 && (w / tw) * (h / th) < 5000) for (let y = 0; y < h; y += th) for (let x = 0; x < w; x += tw) g.drawImage(im, x, y, tw, th);
    return;
  }
  const c = f.crop || [0, 0, 0, 0], n = f.inset || [0, 0, 0, 0];
  const dx = n[0] * w, dy = n[1] * h, dw = w * (1 - n[0] - n[2]), dh = h * (1 - n[1] - n[3]);
  // Draw the whole picture larger and let the clip crop it. Source rectangles
  // are unreliable for SVG images, and a negative crop means a margin.
  const vw = 1 - c[0] - c[2], vh = 1 - c[1] - c[3];
  if (vw <= 0 || vh <= 0) return;
  const W = dw / vw, H = dh / vh;
  g.drawImage(im, dx - c[0] * W, dy - c[1] * H, W, H);
}

// --- Arrow heads ------------------------------------------------------------
const SIZE = { sm: 2, med: 3, lg: 5 };
function arrows(cmds, l, w) {
  const out = cmds.map((c) => c.slice());
  const heads = [];
  const unit = Math.max(w, 1.5);
  const pointOf = (c) => c.slice(-2);
  const last = out.length - 1;
  if (last < 1) return null;
  const trim = (e) => (/triangle|stealth/.test(e.type) ? unit * SIZE[e.l] * 0.8 : 0);
  if (l.tail && out[last][0] !== 'Z') {
    const e = pointOf(out[last]);
    const c = out[last];
    const from = c[0] === 'C' ? (Math.hypot(c[3] - e[0], c[4] - e[1]) > 0.01 ? [c[3], c[4]] : [c[1], c[2]]) : pointOf(out[last - 1]);
    const a = Math.atan2(e[1] - from[1], e[0] - from[0]);
    heads.push({ ...l.tail, x: e[0], y: e[1], a });
    const t = Math.min(trim(l.tail), Math.hypot(e[0] - from[0], e[1] - from[1]) * 0.9);
    c[c.length - 2] -= Math.cos(a) * t; c[c.length - 1] -= Math.sin(a) * t;
  }
  if (l.head) {
    const s = pointOf(out[0]);
    const c = out[1];
    const to = c[0] === 'C' ? (Math.hypot(c[1] - s[0], c[2] - s[1]) > 0.01 ? [c[1], c[2]] : [c[3], c[4]]) : pointOf(cmds[1]);
    const a = Math.atan2(s[1] - to[1], s[0] - to[0]);
    heads.push({ ...l.head, x: s[0], y: s[1], a });
    const t = Math.min(trim(l.head), Math.hypot(s[0] - to[0], s[1] - to[1]) * 0.9);
    out[0][1] -= Math.cos(a) * t; out[0][2] -= Math.sin(a) * t;
  }
  return { cmds: out, heads };
}
function head(g, e, w) {
  const u = Math.max(w, 1.5), L = u * SIZE[e.l], W = (u * SIZE[e.w]) / 2;
  g.save();
  g.translate(e.x, e.y); g.rotate(e.a);
  g.beginPath();
  if (e.type === 'triangle') { g.moveTo(0, 0); g.lineTo(-L, -W); g.lineTo(-L, W); g.closePath(); g.fill(); }
  else if (e.type === 'stealth') { g.moveTo(0, 0); g.lineTo(-L, -W); g.lineTo(-L * 0.65, 0); g.lineTo(-L, W); g.closePath(); g.fill(); }
  else if (e.type === 'arrow') { g.moveTo(-L, -W); g.lineTo(0, 0); g.lineTo(-L, W); g.stroke(); }
  else if (e.type === 'diamond') { g.moveTo(L / 2, 0); g.lineTo(0, -W); g.lineTo(-L / 2, 0); g.lineTo(0, W); g.closePath(); g.fill(); }
  else if (e.type === 'oval') { g.ellipse(0, 0, L / 2, W, 0, 0, Math.PI * 2); g.fill(); }
  g.restore();
}

// --- Tables -----------------------------------------------------------------
function table(g, n, o) {
  const b = n.box;
  g.translate(b.x, b.y);
  const xs = [0];
  for (const w of n.cols) xs.push(xs[xs.length - 1] + w);
  if (!n.ys) { // rows grow to fit their text, as in PowerPoint
    const hs = n.rows.map((r) => r.h);
    const need = (c, i) => { const w = xs[Math.min(i + c.cs, n.cols.length)] - xs[i] - c.text.ins[0] - c.text.ins[2]; return layoutOf(g, c.text, Math.max(4, w)).height + c.text.ins[1] + c.text.ins[3]; };
    n.rows.forEach((r, ri) => r.cells.forEach((c, i) => { if (c && c.text && c.rs === 1 && c.text.vert === 'horz') hs[ri] = Math.max(hs[ri], need(c, i)); }));
    n.rows.forEach((r, ri) => r.cells.forEach((c, i) => { if (c && c.text && c.rs > 1) { const have = hs.slice(ri, ri + c.rs).reduce((x, y) => x + y, 0); const lack = need(c, i) - have; if (lack > 0) hs[Math.min(hs.length - 1, ri + c.rs - 1)] += lack; } }));
    n.ys = [0];
    for (const h of hs) n.ys.push(n.ys[n.ys.length - 1] + h);
  }
  const ys = n.ys;
  const each = (f) => n.rows.forEach((r, ri) => r.cells.forEach((c, i) => { if (c) f(c, xs[i], ys[ri], xs[Math.min(i + c.cs, n.cols.length)] - xs[i], ys[Math.min(ri + c.rs, n.rows.length)] - ys[ri]); }));
  each((c, x, y, w, h) => { if (c.fill && w > 0) { g.save(); g.translate(x, y); g.beginPath(); g.rect(0, 0, w + 0.2, h + 0.2); fillPath(g, c.fill, w, h, o); g.restore(); } });
  each((c, x, y, w, h) => { if (c.text) { g.save(); g.translate(x, y); textBox(g, c.text, { x: 0, y: 0, w, h }, o, { x: b.x + x, y: b.y + y }); g.restore(); } });
  each((c, x, y, w, h) => {
    for (const [k, x1, y1, x2, y2] of [['l', x, y, x, y + h], ['r', x + w, y, x + w, y + h], ['t', x, y, x + w, y], ['b', x, y + h, x + w, y + h]]) {
      const l = c.borders[k];
      if (!l || !l.w) continue;
      g.strokeStyle = l.c; g.lineWidth = l.w; g.lineCap = 'butt'; g.setLineDash(dashFor(l.dash, l.w));
      g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
    }
    g.setLineDash([]);
  });
}

function missing(g, b, label) {
  g.save();
  g.fillStyle = 'rgba(128,128,128,0.12)'; g.strokeStyle = 'rgba(128,128,128,0.6)'; g.lineWidth = 0.75; g.setLineDash([4, 3]);
  g.fillRect(b.x, b.y, b.w, b.h); g.strokeRect(b.x, b.y, b.w, b.h);
  const s = Math.max(5, Math.min(12, b.h / 4, b.w / 12));
  g.font = simpleFont(g, 'Arial', s); g.fillStyle = 'rgba(100,100,100,0.95)'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(label.slice(0, 80), b.x + b.w / 2, b.y + b.h / 2, b.w * 0.95);
  g.restore();
}
function playBadge(g, b) {
  const r = Math.min(b.w, b.h, 120) * 0.18, x = b.w / 2, y = b.h / 2;
  g.fillStyle = 'rgba(0,0,0,0.55)'; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#fff'; g.beginPath(); g.moveTo(x - r * 0.3, y - r * 0.45); g.lineTo(x + r * 0.5, y); g.lineTo(x - r * 0.3, y + r * 0.45); g.closePath(); g.fill();
}
