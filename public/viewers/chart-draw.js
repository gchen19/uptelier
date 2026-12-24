// Draws a parsed Office chart (chart-parse.js) on a canvas, in points.
import { niceScale } from './chart-parse.js';
import { formatValue } from './numfmt.js';
import { simpleFont } from './pptx-text.js';

const SERIES = ['accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6'];
const mixed = (hex, k) => { // variations of the accents after the sixth series
  const c = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgb(${c.map((v) => Math.round(k > 0 ? v + (255 - v) * k : v * (1 + k))).join(',')})`;
};
export function seriesColor(scheme, i) { const h = scheme[SERIES[i % 6]]; const r = Math.floor(i / 6); return r ? mixed(h, [0, -0.35, 0.35, -0.2, 0.2][r % 5]) : `#${h}`; }

export function drawChart(g, chart, w, h, scheme, paintFill) {
  const text = chart.style.color || `#${scheme[scheme.map ? scheme.map.tx1 : 'dk1'] || '000000'}`;
  // Generators leave the size to PowerPoint, which uses 18 pt for python-pptx's
  // charts and 10 pt otherwise; a chart is never allowed to be all labels.
  const fs = Math.min(chart.style.size || 10, Math.max(6, Math.min(w, h) / 14));
  const font = (size, o) => simpleFont(g, chart.font, size, o);
  const grid = 'rgba(128,128,128,0.55)', axisCol = 'rgba(110,110,110,0.9)';
  g.save();
  g.lineJoin = 'round';
  if (chart.bg && chart.bg.t !== 'none') { g.beginPath(); g.rect(0, 0, w, h); paintFill(chart.bg, w, h); }
  if (chart.border && chart.border.t === 'solid') { g.strokeStyle = chart.border.c; g.lineWidth = 0.75; g.strokeRect(0, 0, w, h); }
  let box = { x: 8, y: 8, w: w - 16, h: h - 16 };

  if (chart.title) {
    const s = Math.min(chart.titleStyle.size || fs * 1.2, h / 8);
    g.font = font(s, { bold: chart.titleStyle.bold !== false });
    g.fillStyle = chart.titleStyle.color || text;
    g.textAlign = 'center'; g.textBaseline = 'top';
    const lines = chart.title.split('\n').slice(0, 3);
    lines.forEach((l, i) => g.fillText(clip(g, l, w - 16), w / 2, box.y + i * s * 1.2));
    const th = lines.length * s * 1.2 + 6;
    box = { ...box, y: box.y + th, h: box.h - th };
  }

  const fillOf = (s, i, k) => { const f = (k !== undefined && s.points[k]) || s.fill; return f && f.t !== 'none' ? f : { t: 'solid', c: seriesColor(scheme, i) }; };
  const colorOf = (f) => (f.t === 'solid' ? f.c : f.t === 'grad' ? f.stops[0][1] : f.fg || '#888');
  const lineOf = (s, i) => (s.line ? (s.line.t === 'none' ? null : s.line.t === 'solid' ? s.line.c : colorOf(s.line)) : seriesColor(scheme, i));
  const pie = chart.groups.find((q) => q.type === 'pie');

  // Legend entries: one per series, or one per slice.
  let entries = [];
  if (pie) {
    const s = pie.series[0] || { vals: [], points: {} };
    entries = s.vals.map((_, k) => ({ name: (s.cats && s.cats[k]) || String(k + 1), c: colorOf(s.points[k] || { t: 'solid', c: seriesColor(scheme, k) }), kind: 'box' }));
  } else {
    let n = 0;
    for (const q of chart.groups) for (const s of q.series) {
      const i = Number.isFinite(s.order) ? s.order : n;
      const line = q.type === 'line' || q.type === 'scatter' || (q.type === 'radar' && q.style !== 'filled');
      entries.push({ name: s.name || `Series ${n + 1}`, c: line ? lineOf(s, i) || colorOf((s.marker && s.marker.fill) || fillOf(s, i)) : colorOf(fillOf(s, i)), kind: line ? 'line' : 'box' });
      n++;
    }
  }
  if (chart.legend && entries.length) box = legend(g, chart, entries, box, Math.min(chart.legendStyle.size || fs, fs), font, chart.legendStyle.color || text);

  if (pie) drawPie();
  else if (chart.groups[0].type === 'radar') drawRadar(chart.groups[0]);
  else drawXY();
  g.restore();

  function label(t, x, y, { color = text, size = fs, align = 'center', base = 'middle', halo = false, bold } = {}) {
    if (!t) return;
    g.font = font(size, { bold }); g.textAlign = align; g.textBaseline = base;
    if (halo) { g.strokeStyle = 'rgba(255,255,255,0.75)'; g.lineWidth = 2; g.strokeText(t, x, y); }
    g.fillStyle = color;
    g.fillText(t, x, y);
  }
  function labelText(s, k, total, cat) {
    const own = s.labels.points[k];
    if (own === null || (own === undefined && !s.labels.all)) return '';
    const l = own || s.labels; const v = s.vals[k]; const out = [];
    if (l.text) return l.text;
    if (l.ser) out.push(s.name);
    if (l.cat) out.push(cat);
    if (l.val) out.push(formatValue(v, l.fmt && !/%/.test(l.fmt) ? l.fmt : /%/.test(l.fmt) && !l.pct ? l.fmt : (s.vals.format || 'General')));
    if (l.pct && total) out.push(formatValue(v / total, /%/.test(l.fmt) ? l.fmt : '0%'));
    return out.join(', ');
  }

  function labelStyle(s, k) { const p = s.labels.points[k]; return { ...s.labels.style, ...(p ? p.style : {}) }; }

  function drawPie() {
    const rings = pie.series.length;
    const R = Math.min(box.w, box.h) / 2 * 0.94, cx = box.x + box.w / 2, cy = box.y + box.h / 2;
    if (R <= 2) return;
    const hole = pie.hole ? (R * pie.hole) / 100 : 0;
    pie.series.forEach((s, si) => {
      const total = s.vals.reduce((a, v) => a + Math.max(0, v || 0), 0);
      if (!total) return;
      const r1 = hole ? hole + ((R - hole) * (si + 1)) / rings : R, r0 = hole ? hole + ((R - hole) * si) / rings : 0;
      if (!hole && si) return; // a pie shows its first series only
      let a = (pie.start - 90) * Math.PI / 180;
      s.vals.forEach((v, k) => {
        if (!(v > 0)) return;
        const da = (v / total) * Math.PI * 2;
        g.beginPath();
        g.arc(cx, cy, r1, a, a + da);
        if (r0) g.arc(cx, cy, r0, a + da, a, true); else g.lineTo(cx, cy);
        g.closePath();
        const f = s.points[k] || { t: 'solid', c: seriesColor(scheme, k) };
        g.fillStyle = colorOf(f);
        g.fill();
        g.strokeStyle = 'rgba(255,255,255,0.8)'; g.lineWidth = 0.75; g.stroke();
        a += da;
      });
      if (s.labels) {
        a = (pie.start - 90) * Math.PI / 180;
        s.vals.forEach((v, k) => {
          if (!(v > 0)) return;
          const da = (v / total) * Math.PI * 2, m = a + da / 2;
          a += da;
          const t = labelText(s, k, total, (s.cats && s.cats[k]) || String(k + 1));
          const col = colorOf(s.points[k] || { t: 'solid', c: seriesColor(scheme, k) });
          const rr = r0 ? (r0 + r1) / 2 : r1 * (da < 0.5 ? 0.86 : 0.7);
          label(t, cx + rr * Math.cos(m), cy + rr * Math.sin(m), { color: labelStyle(s, k).color || (dark(col) ? '#fff' : '#111'), size: Math.min(labelStyle(s, k).size || fs, R / 4) });
        });
      }
    });
  }

  function drawRadar(q) {
    const cats = (q.series[0] && q.series[0].cats) || [];
    const n = Math.max(cats.length, ...q.series.map((s) => s.vals.length));
    if (!n) return;
    const R = Math.min(box.w, box.h) / 2 - fs * 1.6, cx = box.x + box.w / 2, cy = box.y + box.h / 2;
    const all = q.series.flatMap((s) => s.vals).filter((v) => v !== null);
    const ax = chart.axes.find((a) => a.kind === 'val') || {};
    const sc = niceScale(Math.min(...all), Math.max(...all), 5);
    const lo = ax.min ?? sc.min, hi = ax.max ?? sc.max;
    const at = (k, v) => { const a = (k / n) * Math.PI * 2 - Math.PI / 2, r = (R * (v - lo)) / (hi - lo || 1); return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; };
    g.strokeStyle = grid; g.lineWidth = 0.6;
    const ring = Math.max(sc.step, (hi - lo) / 20); // an axis limit from the file may be far beyond the data
    for (let v = lo + ring; v <= hi + 1e-9 && v + ring > v; v += ring) { g.beginPath(); for (let k = 0; k <= n; k++) g[k ? 'lineTo' : 'moveTo'](...at(k % n, v)); g.stroke(); label(formatValue(v, ax.fmt || 'General'), cx - 3, at(0, v)[1], { align: 'right', size: fs * 0.8 }); }
    for (let k = 0; k < n; k++) { g.beginPath(); g.moveTo(cx, cy); g.lineTo(...at(k, hi)); g.stroke(); const [x, y] = at(k, hi + (hi - lo) * 0.08); label(cats[k] || String(k + 1), x, y, { align: Math.abs(x - cx) < 4 ? 'center' : x < cx ? 'right' : 'left' }); }
    q.series.forEach((s, si) => {
      const i = Number.isFinite(s.order) ? s.order : si;
      g.beginPath();
      for (let k = 0; k < n; k++) g[k ? 'lineTo' : 'moveTo'](...at(k, s.vals[k] ?? lo));
      g.closePath();
      if (q.style === 'filled') { g.globalAlpha = 0.6; g.fillStyle = colorOf(fillOf(s, i)); g.fill(); g.globalAlpha = 1; }
      g.strokeStyle = lineOf(s, i) || colorOf(fillOf(s, i)); g.lineWidth = s.width || 2; g.stroke();
    });
  }

  function drawXY() {
    const groups = chart.groups.filter((q) => q.series.length);
    const axis = (id) => chart.axes.find((a) => a.id === id);
    const isX = (a) => a && (a.pos === 'b' || a.pos === 't');
    const horiz = groups.some((q) => q.type === 'bar' && q.dir === 'bar');
    const scatter = groups.some((q) => q.type === 'scatter');
    // Which value axis each group is plotted against, and the range it needs.
    const vAxes = new Map();
    for (const q of groups) {
      let va;
      if (scatter) va = q.axIds.map(axis).find((a) => a && a.kind === 'val' && !isX(a)); else va = q.axIds.map(axis).find((a) => a && a.kind === 'val');
      va = va || { id: `auto${q.axIds.join()}`, kind: 'val', pos: 'l', fmt: '', grid: true, labels: true, style: {} };
      q.va = va;
      if (!vAxes.has(va.id)) vAxes.set(va.id, { ax: va, lo: Infinity, hi: -Infinity, bar: false });
      const r = vAxes.get(va.id);
      const stacked = /stacked/i.test(q.grouping), pct = q.grouping === 'percentStacked';
      if (q.type === 'bar' || q.type === 'area') r.bar = true;
      if (pct) { r.lo = Math.min(r.lo, q.series.some((s) => s.vals.some((v) => v < 0)) ? -1 : 0); r.hi = Math.max(r.hi, 1); r.pct = true; } else if (stacked) {
        const n = Math.max(...q.series.map((s) => s.vals.length));
        for (let k = 0; k < n; k++) { let p = 0, m = 0; for (const s of q.series) { const v = s.vals[k] || 0; if (v > 0) p += v; else m += v; } r.hi = Math.max(r.hi, p); r.lo = Math.min(r.lo, m); }
      } else for (const s of q.series) for (const v of s.vals) if (v !== null) { r.lo = Math.min(r.lo, v); r.hi = Math.max(r.hi, v); }
    }
    const scaleFor = (r, len, minGap) => {
      const a = r.ax;
      if (a.log > 1 && r.lo > 0) { const lo = a.min || 10 ** Math.floor(Math.log10(r.lo)), hi = a.max || 10 ** Math.ceil(Math.log10(r.hi)); const t = []; for (let v = lo; v > 0 && v <= hi * 1.0001 && t.length < 60; v *= Math.max(2, a.log)) t.push(v); return { lo, hi, ticks: t, log: true }; }
      if (r.bar) { r.lo = Math.min(0, r.lo); r.hi = Math.max(0, r.hi); }
      const count = Math.max(2, Math.min(8, Math.floor(len / minGap)));
      const sc = niceScale(a.min ?? r.lo, a.max ?? r.hi, count, { zero: a.min === null || a.min === undefined });
      if (r.pct) { sc.min = Math.min(0, r.lo); sc.max = 1; sc.step = len / minGap > 9 ? 0.1 : 0.2; }
      const lo = a.min ?? sc.min, hi = a.max ?? sc.max;
      const step = a.major && (hi - lo) / a.major <= Math.max(2, len / (minGap * 0.8)) ? a.major : sc.step;
      const t = [];
      for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-6 && t.length < 60; v += step) t.push(Math.abs(v) < step * 1e-9 ? 0 : v);
      return { lo, hi, ticks: t };
    };
    const fmtV = (r, v) => formatValue(v, r.pct ? '0%' : r.ax.fmt && !/^general$/i.test(r.ax.fmt) ? r.ax.fmt : 'General');
    const catAx = scatter ? null : groups[0].axIds.map(axis).find((a) => a && a.kind === 'cat') || { labels: true, style: {} };
    const xAx = scatter ? groups[0].axIds.map(axis).find((a) => a && a.kind === 'val' && isX(a)) || { labels: true, grid: false, style: {} } : null;
    const first = groups.flatMap((q) => q.series).find((s) => s.cats && s.cats.length);
    const nCat = scatter ? 0 : Math.max(...groups.flatMap((q) => q.series.map((s) => Math.max(s.vals.length, s.cats ? s.cats.length : 0))));
    const catFmt = (first && first.cats && first.cats.format) || '';
    const cats = Array.from({ length: nCat }, (_, k) => { const c = first && first.cats[k]; if (c === undefined || c === null) return first ? '' : String(k + 1); return catFmt && !/general/i.test(catFmt) && c !== '' && Number.isFinite(+c) ? formatValue(+c, catFmt) : String(c); });

    const list = [...vAxes.values()].map((r, i) => ({ ...r, i, right: i > 0 }));
    const p = { x: box.x, y: box.y + fs * 0.6, w: box.w, h: box.h - fs * 0.6 };
    const asz = (a) => Math.min((a && a.style && a.style.size) || fs, fs);
    // Room for axis titles and labels, then the plot rectangle is what's left.
    const vLen = () => (horiz ? p.w : p.h);
    for (const r of list) {
      r.size = asz(r.ax);
      r.sc = scaleFor(r, vLen() * 0.8, horiz ? r.size * 4.5 : r.size * 2.2);
      g.font = font(r.size);
      r.text = r.sc.ticks.map((v) => fmtV(r, v));
      const lw = r.ax.deleted || !r.ax.labels ? 0 : Math.max(...r.text.map((t) => g.measureText(t).width)) + 5;
      const tw = r.ax.title && !r.ax.deleted ? r.size * 1.5 : 0;
      if (horiz) { const need = (lw ? r.size * 1.6 : 2) + tw; p.h -= need; if (r.right) p.y += need; } else { p.w -= lw + tw; if (!r.right) p.x += lw + tw; }
      r.lw = lw;
    }
    const csz = asz(catAx || xAx);
    g.font = font(csz);
    let xs = null, rotate = false, every = 1, catLines = null;
    if (scatter) {
      const vx = groups.flatMap((q) => q.series.flatMap((s) => s.vals.map((_, k) => (s.xs ? s.xs[k] : k + 1)))).filter((v) => v !== null && v !== undefined);
      const r = { ax: xAx, lo: Math.min(...vx), hi: Math.max(...vx) };
      const need = (xAx.labels && !xAx.deleted ? csz * 1.6 : 2) + (xAx.title ? csz * 1.5 : 0);
      p.h -= need;
      xs = { ...r, sc: scaleFor(r, p.w, csz * 4), need };
      const last = formatValue(xs.sc.hi, xAx.fmt || 'General');
      p.w -= g.measureText(last).width / 2;
    } else if (horiz) {
      const show = catAx.labels && !catAx.deleted;
      const lw = show ? Math.min(p.w * 0.4, Math.max(...cats.map((c) => g.measureText(c).width), 0) + 6) : 2;
      const tw = catAx.title ? csz * 1.5 : 0;
      p.x += lw + tw; p.w -= lw + tw + 6;
      every = Math.max(1, Math.ceil((nCat * csz * 1.15) / Math.max(1, p.h)));
    } else {
      const show = catAx.labels && !catAx.deleted;
      const slot = p.w / Math.max(1, nCat);
      const widest = Math.max(...cats.map((c) => g.measureText(c).width), 0);
      if (show && widest > slot * 0.95) {
        catLines = cats.map((c) => wrap(g, c, slot * 0.95, 2));
        if (!catLines.every(Boolean)) { catLines = null; if (slot >= csz * 1.1) rotate = true; else { every = Math.ceil((csz * 1.1) / slot); rotate = widest > slot * every; } }
      }
      const lh = !show ? 2 : rotate ? Math.min(p.h * 0.35, widest * 0.75 + csz) : catLines && catLines.some((c) => c.length > 1) ? csz * 2.8 : csz * 1.6;
      p.h -= lh + (catAx.title ? csz * 1.5 : 0);
    }
    if (p.w < 8 || p.h < 8) return;

    const posV = (r, v) => { const { lo, hi, log } = r.sc; let k = log ? (Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo)) : (v - lo) / (hi - lo || 1); if (r.ax.reverse) k = 1 - k; return horiz ? p.x + k * p.w : p.y + p.h - k * p.h; };
    const slot = (horiz ? p.h : p.w) / Math.max(1, nCat);
    const rev = catAx && catAx.reverse;
    const posC = (k) => { const q = (k + 0.5) * slot; return horiz ? (rev ? p.y + q : p.y + p.h - q) : rev ? p.x + p.w - q : p.x + q; };
    // Lines alone may start on the axis itself (crossBetween), bars never do.
    const X = (s, k) => { const v = s.xs ? s.xs[k] : k + 1; let q = (v - xs.sc.lo) / (xs.sc.hi - xs.sc.lo || 1); if (xAx.reverse) q = 1 - q; return p.x + q * p.w; };

    // Gridlines and value axes.
    for (const r of list) {
      r.sc.ticks.forEach((v, i) => {
        const at = posV(r, v);
        if (r.ax.grid && !r.right) { g.strokeStyle = r.ax.gridColor || grid; g.lineWidth = 0.6; g.beginPath(); if (horiz) { g.moveTo(at, p.y); g.lineTo(at, p.y + p.h); } else { g.moveTo(p.x, at); g.lineTo(p.x + p.w, at); } g.stroke(); }
        if (!r.ax.deleted && r.ax.labels) {
          const o = { size: r.size, color: r.ax.style.color || text };
          if (horiz) label(r.text[i], at, r.right ? p.y - r.size * 0.8 : p.y + p.h + r.size * 0.8, o);
          else label(r.text[i], r.right ? p.x + p.w + 4 : p.x - 4, at, { ...o, align: r.right ? 'left' : 'right' });
        }
      });
      if (r.ax.title && !r.ax.deleted) {
        if (horiz) label(r.ax.title, p.x + p.w / 2, p.y + p.h + r.size * 2.3, { size: r.size, bold: true });
        else { g.save(); g.translate(r.right ? p.x + p.w + r.lw + r.size * 0.8 : p.x - r.lw - r.size * 0.7, p.y + p.h / 2); g.rotate(-Math.PI / 2); label(clip(g, r.ax.title.replace(/\n/g, ' '), p.h), 0, 0, { size: r.size, bold: true }); g.restore(); }
      }
    }
    if (scatter) {
      xs.sc.ticks.forEach((v) => {
        const at = p.x + ((v - xs.sc.lo) / (xs.sc.hi - xs.sc.lo || 1)) * p.w;
        if (xAx.grid) { g.strokeStyle = grid; g.lineWidth = 0.6; g.beginPath(); g.moveTo(at, p.y); g.lineTo(at, p.y + p.h); g.stroke(); }
        if (xAx.labels && !xAx.deleted) label(formatValue(v, xAx.fmt && !/^general$/i.test(xAx.fmt) ? xAx.fmt : 'General'), at, p.y + p.h + csz * 0.8, { size: csz, color: xAx.style.color || text });
      });
      if (xAx.title) label(xAx.title, p.x + p.w / 2, p.y + p.h + csz * 2.3, { size: csz, bold: true });
    }

    // Series.
    const zeroOf = (r) => posV(r, r.sc.log ? r.sc.lo : Math.min(r.sc.hi, Math.max(r.sc.lo, 0)));
    const later = [];
    let n = 0;
    g.save();
    g.beginPath(); g.rect(p.x - 6, p.y - 6, p.w + 12, p.h + 12); g.clip();
    for (const q of [...groups].sort((a, b) => order(a) - order(b))) {
      const r = list.find((x) => x.ax === q.va);
      const stacked = /stacked/i.test(q.grouping), pct = q.grouping === 'percentStacked';
      const N = q.series.length;
      const totals = pct ? Array.from({ length: nCat }, (_, k) => q.series.reduce((a, s) => a + Math.abs(s.vals[k] || 0), 0)) : null;
      const pos = new Array(nCat).fill(0), neg = new Array(nCat).fill(0);
      const value = (s, k) => { const v = s.vals[k]; return v === null || v === undefined ? null : pct ? (totals[k] ? v / totals[k] : 0) : v; };
      q.series.forEach((s, si) => {
        const i = Number.isFinite(s.order) ? s.order : n;
        n++;
        if (q.type === 'bar') {
          const ov = stacked ? 1 : q.overlap / 100;
          const bw = slot / ((stacked ? 1 : N - (N - 1) * ov) + q.gap / 100);
          const step = bw * (1 - ov);
          for (let k = 0; k < s.vals.length; k++) {
            const v = value(s, k);
            if (v === null) continue;
            let a = 0, b = v;
            if (stacked) { const acc = v >= 0 ? pos : neg; a = acc[k]; b = a + v; acc[k] = b; }
            const c = posC(k), total = bw + step * (N - 1) * (stacked ? 0 : 1);
            const off = stacked ? -bw / 2 : -total / 2 + si * step;
            const p0 = a === 0 ? zeroOf(r) : posV(r, a), p1 = posV(r, b);
            const f = fillOf(s, q.vary && N === 1 && !s.fill ? k : i, k);
            g.beginPath();
            // Horizontal bars list series bottom to top, like the categories.
            const o2 = horiz && !rev ? -off - bw : off;
            if (horiz) g.rect(Math.min(p0, p1), c + o2, Math.abs(p1 - p0), bw); else g.rect(c + off, Math.min(p0, p1), bw, Math.abs(p1 - p0));
            g.fillStyle = f.t === 'grad' || f.t === 'pat' ? colorOf(f) : colorOf(f);
            g.fill();
            if (s.line && s.line.t === 'solid') { g.strokeStyle = s.line.c; g.lineWidth = s.width || 0.75; g.stroke(); }
            if (s.labels) later.push(() => {
              const t = labelText(s, k, 0, cats[k]);
              const inside = stacked || /^(ctr|in)/.test(s.labels.pos);
              const size = s.labels.style.size ? Math.min(s.labels.style.size, fs * 1.2) : fs * 0.95;
              const col = s.labels.style.color || (inside && dark(colorOf(f)) ? '#fff' : text);
              const m = c + (horiz ? o2 : off) + bw / 2;
              if (horiz) label(t, inside ? (p0 + p1) / 2 : p1 + (v < 0 ? -3 : 3), m, { size, color: col, align: inside ? 'center' : v < 0 ? 'right' : 'left' });
              else label(t, m, inside ? (p0 + p1) / 2 : p1 + (v < 0 ? size * 0.7 : -size * 0.6), { size, color: col });
            });
          }
          return;
        }
        // Lines, areas, scatter.
        const pts = [];
        for (let k = 0; k < s.vals.length; k++) {
          const v = value(s, k);
          if (v === null) { pts.push(null); continue; }
          let y = v, lo = 0;
          if (stacked) { lo = pos[k]; y = lo + v; pos[k] = y; }
          pts.push(q.type === 'scatter' ? (s.xs && s.xs[k] === null ? null : [X(s, k), posV(r, y), 0, k]) : [posC(k), posV(r, y), stacked && lo ? posV(r, lo) : zeroOf(r), k]);
        }
        const runs = [];
        let cur = null;
        for (const pt of pts) { if (!pt) cur = null; else { if (!cur) runs.push((cur = [])); cur.push(pt); } }
        if (q.type === 'area') {
          for (const run of runs) { g.beginPath(); run.forEach((a, j) => g[j ? 'lineTo' : 'moveTo'](a[0], a[1])); for (const a of run.slice().reverse()) g.lineTo(a[0], a[2]); g.closePath(); g.fillStyle = colorOf(fillOf(s, i)); g.fill(); }
          return;
        }
        const bubble = s.sizes && s.sizes.some((v) => v > 0);
        const lc = bubble ? null : lineOf(s, i);
        const noLine = q.type === 'scatter' && (/marker/i.test(q.style) && !/line/i.test(q.style) && !s.line);
        if (lc && !noLine) {
          g.strokeStyle = lc; g.lineWidth = Math.min(s.width || 2.25, 6); g.setLineDash(dashFor(s.dash, g.lineWidth));
          for (const run of runs) { g.beginPath(); trace(g, run, s.smooth); g.stroke(); }
          g.setLineDash([]);
        }
        const mk = s.marker;
        const showMarks = bubble || (mk ? mk.sym !== 'none' : q.type === 'scatter' ? noLine || /marker/i.test(q.style) : q.markers && s.vals.length <= 60);
        if (showMarks) {
          const mc = mk && mk.fill && mk.fill.t === 'solid' ? mk.fill.c : lc || colorOf(fillOf(s, i));
          const max = bubble ? Math.max(...s.sizes.map((v) => v || 0)) : 0;
          for (const a of pts) if (a) { const size = bubble ? Math.sqrt((s.sizes[a[3]] || 0) / max) * Math.min(p.w, p.h) * 0.25 : Math.min(((mk && mk.size) || 5) + 1, 14); g.globalAlpha = bubble ? 0.7 : 1; mark(g, mk && mk.sym !== 'auto' ? mk.sym : bubble ? 'circle' : ['diamond', 'square', 'triangle', 'circle'][i % 4], a[0], a[1], size, mc); g.globalAlpha = 1; }
        }
        if (s.labels) later.push(() => { const size = Math.min(s.labels.style.size || fs * 0.95, fs * 1.2); for (const a of pts) if (a) label(labelText(s, a[3], 0, cats[a[3]] || ''), a[0], a[1] - size * 0.9, { size, color: s.labels.style.color || text, halo: true }); });
      });
    }
    g.restore();
    later.forEach((f) => f());

    // Category axis on top of the bars.
    g.strokeStyle = (catAx || xAx).line || axisCol; g.lineWidth = 0.8;
    const base = list[0];
    if ((catAx || xAx).line !== null && !(catAx || xAx).deleted) { const z = zeroOf(base); g.beginPath(); if (horiz) { g.moveTo(z, p.y); g.lineTo(z, p.y + p.h); } else { g.moveTo(p.x, z); g.lineTo(p.x + p.w, z); } g.stroke(); }
    if (!base.ax.deleted && base.ax.line !== null && (base.ax.line || scatter)) { g.strokeStyle = base.ax.line || axisCol; g.beginPath(); if (horiz) { g.moveTo(p.x, p.y + p.h); g.lineTo(p.x + p.w, p.y + p.h); } else { g.moveTo(p.x, p.y); g.lineTo(p.x, p.y + p.h); } g.stroke(); }
    if (catAx && catAx.labels && !catAx.deleted) {
      const color = catAx.style.color || text;
      for (let k = 0; k < nCat; k += every) {
        const at = posC(k);
        g.font = font(csz);
        if (horiz) label(clip(g, cats[k], p.x - box.x - 4), p.x - 5, at, { align: 'right', size: csz, color });
        else if (rotate) { g.save(); g.translate(at + csz * 0.3, p.y + p.h + 4); g.rotate(-Math.PI / 4); label(clip(g, cats[k], p.h * 0.5), 0, 0, { align: 'right', base: 'top', size: csz, color }); g.restore(); }
        else (catLines ? catLines[k] : [cats[k]]).forEach((l, i) => label(l, at, p.y + p.h + csz * (0.85 + i * 1.15), { size: csz, color }));
      }
    }
    if (catAx && catAx.title) {
      if (horiz) { g.save(); g.translate(box.x + csz * 0.6, p.y + p.h / 2); g.rotate(-Math.PI / 2); label(catAx.title, 0, 0, { size: csz, bold: true }); g.restore(); } else label(catAx.title, p.x + p.w / 2, box.y + box.h - csz * 0.5, { size: csz, bold: true });
    }
  }
}

const order = (q) => ({ area: 0, bar: 1, line: 2, scatter: 3 }[q.type] || 0);
function dashFor(d, w) { const u = Math.max(1, w); return { dash: [4 * u, 3 * u], sysDash: [3 * u, u], lgDash: [8 * u, 3 * u], dot: [u, 3 * u], sysDot: [u, u], dashDot: [4 * u, 3 * u, u, 3 * u], lgDashDot: [8 * u, 3 * u, u, 3 * u], sysDashDot: [3 * u, u, u, u] }[d] || []; }
export { dashFor };
function trace(g, run, smooth) {
  run.forEach((a, j) => {
    if (!j) { g.moveTo(a[0], a[1]); return; }
    if (!smooth) { g.lineTo(a[0], a[1]); return; }
    const p0 = run[j - 2] || run[j - 1], p1 = run[j - 1], p3 = run[j + 1] || a;
    g.bezierCurveTo(p1[0] + (a[0] - p0[0]) / 6, p1[1] + (a[1] - p0[1]) / 6, a[0] - (p3[0] - p1[0]) / 6, a[1] - (p3[1] - p1[1]) / 6, a[0], a[1]);
  });
}
function mark(g, sym, x, y, s, c) {
  const r = s / 2;
  g.fillStyle = c; g.strokeStyle = c; g.lineWidth = 1.25;
  g.beginPath();
  if (sym === 'square') g.rect(x - r, y - r, s, s);
  else if (sym === 'diamond') { g.moveTo(x, y - r); g.lineTo(x + r, y); g.lineTo(x, y + r); g.lineTo(x - r, y); g.closePath(); }
  else if (sym === 'triangle') { g.moveTo(x, y - r); g.lineTo(x + r, y + r); g.lineTo(x - r, y + r); g.closePath(); }
  else if (sym === 'x' || sym === 'star' || sym === 'plus') {
    if (sym !== 'plus') { g.moveTo(x - r, y - r); g.lineTo(x + r, y + r); g.moveTo(x + r, y - r); g.lineTo(x - r, y + r); }
    if (sym !== 'x') { g.moveTo(x, y - r); g.lineTo(x, y + r); g.moveTo(x - r, y); g.lineTo(x + r, y); }
    g.stroke();
    return;
  } else if (sym === 'dash') g.rect(x - r, y - 1, s, 2);
  else g.arc(x, y, r, 0, Math.PI * 2);
  g.fill();
}
export function dark(c) { const m = /(\d+)\D+(\d+)\D+(\d+)/.exec(c.startsWith('#') ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).join(',') : c); return m ? 0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3] < 140 : false; }
function clip(g, t, w) { if (g.measureText(t).width <= w) return t; let n = t.length; while (n > 1 && g.measureText(`${t.slice(0, n)}…`).width > w) n--; return `${t.slice(0, n)}…`; }
function wrap(g, t, w, max) {
  const out = [''];
  for (const q of t.split(' ')) { const c = out[out.length - 1]; const j = c ? `${c} ${q}` : q; if (g.measureText(j).width <= w) out[out.length - 1] = j; else if (c && out.length < max && g.measureText(q).width <= w) out.push(q); else return null; }
  return out;
}
function legend(g, chart, entries, box, size, font, color) {
  g.font = font(size);
  const key = size * 1.5, gap = size;
  const put = (e, x, y) => {
    g.fillStyle = e.c; g.strokeStyle = e.c;
    if (e.kind === 'line') { g.lineWidth = 2; g.beginPath(); g.moveTo(x, y); g.lineTo(x + key * 0.8, y); g.stroke(); } else g.fillRect(x + key * 0.15, y - size * 0.35, size * 0.7, size * 0.7);
    g.fillStyle = color; g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillText(e.t, x + key, y);
  };
  if (chart.legend === 'r' || chart.legend === 'l' || chart.legend === 'tr') {
    const max = box.w * 0.4;
    let w = 0;
    for (const e of entries) { e.t = clip(g, e.name, max - key); w = Math.max(w, g.measureText(e.t).width + key); }
    const fit = Math.max(1, Math.floor(box.h / (size * 1.45)));
    const list = entries.slice(0, fit);
    const y0 = chart.legend === 'tr' ? box.y + size : box.y + box.h / 2 - ((list.length - 1) * size * 1.45) / 2;
    const x = chart.legend === 'l' ? box.x : box.x + box.w - w;
    list.forEach((e, i) => put(e, x, y0 + i * size * 1.45));
    return chart.legend === 'l' ? { ...box, x: box.x + w + 8, w: box.w - w - 8 } : { ...box, w: box.w - w - 8 };
  }
  const rows = [[]];
  let x = 0;
  for (const e of entries) {
    e.t = clip(g, e.name, box.w - key);
    const w = g.measureText(e.t).width + key + gap;
    if (x + w - gap > box.w && rows[rows.length - 1].length) { rows.push([]); x = 0; }
    e.w = w; x += w;
    rows[rows.length - 1].push(e);
  }
  const shown = rows.slice(0, 3), h = shown.length * size * 1.45;
  const y = chart.legend === 't' ? box.y + size * 0.7 : box.y + box.h - h + size * 0.7;
  shown.forEach((r, i) => { let px = box.x + (box.w - r.reduce((a, e) => a + e.w, -gap)) / 2; for (const e of r) { put(e, px, y + i * size * 1.45); px += e.w; } });
  return chart.legend === 't' ? { ...box, y: box.y + h + 4, h: box.h - h - 4 } : { ...box, h: box.h - h - 4 };
}
