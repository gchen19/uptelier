// DrawingML charts (c:chartSpace) as plain data, for slides. Pure.
//
// -> { title, groups: [{ type, dir, grouping, gap, overlap, hole, axIds, series }],
//      axes: [{ id, kind: 'cat'|'val', pos, deleted, min, max, major, title, fmt, grid, reverse, log, labels }],
//      legend: 'r'|'l'|'t'|'b'|'tr'|null, bg, size }
// series: { name, cats, vals, xs, sizes, fill, line, width, marker, smooth, points: { i: fill }, labels }
import { child, kids, find, num, bool } from './xml.js';
import { parseColor, parseFill, css } from './dml-color.js';

const TYPES = {
  barChart: 'bar', bar3DChart: 'bar', lineChart: 'line', line3DChart: 'line', pieChart: 'pie', pie3DChart: 'pie', ofPieChart: 'pie', doughnutChart: 'pie',
  areaChart: 'area', area3DChart: 'area', scatterChart: 'scatter', bubbleChart: 'scatter', radarChart: 'radar', stockChart: 'line', surfaceChart: 'line', surface3DChart: 'line',
};
const MAX_POINTS = 20000;
const isIndex = (i) => Number.isInteger(i) && i >= 0 && i < MAX_POINTS;

function cache(node) { // c:cat / c:val / c:tx -> array of strings (or numbers)
  const c = find(node, 'strCache') || find(node, 'numCache') || find(node, 'strLit') || find(node, 'numLit');
  if (c) {
    const n = Math.max(0, Math.min(MAX_POINTS, Math.floor(num((child(c, 'ptCount') || { attrs: {} }).attrs.val, 0)) || 0));
    const out = new Array(n).fill(null);
    for (const p of kids(c, 'pt')) { const i = +p.attrs.idx; if (isIndex(i)) out[i] = (child(p, 'v') || { text: '' }).text; }
    out.format = (child(c, 'formatCode') || { text: '' }).text;
    return out;
  }
  const lv = kids(find(node, 'multiLvlStrCache'), 'lvl')[0]; // the innermost level
  if (lv) { const out = []; for (const p of kids(lv, 'pt')) if (isIndex(+p.attrs.idx)) out[+p.attrs.idx] = (child(p, 'v') || { text: '' }).text; return out; }
  return null;
}
const nums = (a) => (a ? Object.assign(Array.from(a, (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(+v) ? +v : null)), { format: a.format }) : null);
const val = (n, k, d) => { const c = child(n, k); return c && c.attrs.val !== undefined ? c.attrs.val : d; };
const flag = (n, k, d = false) => { const c = child(n, k); return c ? bool(c.attrs.val, true) : d; };

function richText(node) {
  const paras = kids(find(node, 'rich'), 'p');
  if (!paras.length) { const c = cache(node); return c ? c.filter(Boolean).join(' ') : ''; }
  return paras.map((p) => p.kids.map((r) => (r.name === 'r' || r.name === 'fld' ? (child(r, 't') || { text: '' }).text : r.name === 'br' ? '\n' : '')).join('')).join('\n');
}
function textStyle(node, scheme) {
  const r = find(node, 'defRPr') || find(node, 'rPr');
  if (!r) return {};
  const f = child(r, 'solidFill');
  return { size: r.attrs.sz ? num(r.attrs.sz) / 100 : undefined, color: f ? css(parseColor(f, scheme)) : undefined, bold: r.attrs.b !== undefined ? bool(r.attrs.b) : undefined };
}
function labels(node, scheme) {
  if (!node || flag(node, 'delete')) return null;
  const d = {
    val: flag(node, 'showVal'), cat: flag(node, 'showCatName'), ser: flag(node, 'showSerName'), pct: flag(node, 'showPercent'),
    fmt: (child(node, 'numFmt') || { attrs: {} }).attrs.formatCode || '', pos: val(node, 'dLblPos', ''), style: textStyle(child(node, 'txPr'), scheme),
  };
  const any = (x) => x.val || x.cat || x.ser || x.pct;
  // Single points may carry their own label, or have it removed.
  const points = {};
  for (const l of kids(node, 'dLbl')) {
    const i = val(l, 'idx', 0);
    if (flag(l, 'delete')) { points[i] = null; continue; }
    const own = labels({ name: 'dLbls', attrs: {}, kids: l.kids, text: '' }, scheme);
    if (own) points[i] = { ...own, text: child(l, 'tx') ? richText(child(l, 'tx')) : '' };
  }
  d.points = points;
  d.all = !!any(d);
  return any(d) || Object.values(points).some(Boolean) ? d : null;
}
function shapeStyle(sp, scheme, media = () => null) {
  if (!sp) return {};
  const ln = child(sp, 'ln');
  const lf = parseFill(ln, scheme, null, () => null);
  return { fill: parseFill(sp, scheme, null, media), line: lf, width: ln && ln.attrs.w ? num(ln.attrs.w) / 12700 : undefined, dash: ln ? val(ln, 'prstDash', null) : null };
}

export function parseChart(xml, scheme, media = () => null) {
  const space = child(xml, 'chartSpace') || xml.kids[0];
  const chart = child(space, 'chart');
  if (!chart) throw new Error('no chart');
  const plot = child(chart, 'plotArea');
  const groups = [], axes = [];
  let vary = false;
  for (const g of plot.kids) {
    const type = TYPES[g.name];
    if (type) {
      vary = vary || flag(g, 'varyColors', type === 'pie');
      const group = {
        type, dir: val(g, 'barDir', 'col'), grouping: val(g, 'grouping', type === 'bar' ? 'clustered' : 'standard'),
        gap: num(val(g, 'gapWidth', 150), 150), overlap: num(val(g, 'overlap', 0)), hole: g.name === 'doughnutChart' ? num(val(g, 'holeSize', 50), 50) : 0,
        start: num(val(g, 'firstSliceAng', 0)), style: val(g, g.name === 'radarChart' ? 'radarStyle' : 'scatterStyle', ''),
        axIds: kids(g, 'axId').map((a) => a.attrs.val), vary: flag(g, 'varyColors', type === 'pie'), series: [], markers: flag(g, 'marker', type !== 'line'),
      };
      const gl = labels(child(g, 'dLbls'), scheme);
      for (const s of kids(g, 'ser')) {
        const tx = cache(child(s, 'tx')) || [];
        const txv = child(s, 'tx', 'v');
        const mk = child(s, 'marker');
        const points = {};
        for (const d of kids(s, 'dPt')) { const st = shapeStyle(child(d, 'spPr'), scheme); if (st.fill) points[val(d, 'idx', 0)] = st.fill; }
        const x = child(s, 'xVal');
        const xs = nums(cache(x));
        group.series.push({
          order: num(val(s, 'idx', group.series.length)), name: tx.filter(Boolean).join(' ') || (txv ? txv.text : ''),
          cats: cache(child(s, 'cat')) || (type === 'scatter' ? null : cache(x)), vals: nums(cache(child(s, 'val') || child(s, 'yVal'))) || [],
          xs: xs && xs.some((v) => v !== null) ? xs : null, sizes: nums(cache(child(s, 'bubbleSize'))),
          ...shapeStyle(child(s, 'spPr'), scheme), points,
          marker: mk ? { sym: val(mk, 'symbol', 'auto'), size: num(val(mk, 'size', 5), 5), ...shapeStyle(child(mk, 'spPr'), scheme) } : null,
          smooth: flag(s, 'smooth'), labels: child(s, 'dLbls') ? labels(child(s, 'dLbls'), scheme) : gl,
        });
      }
      groups.push(group);
    } else if (/^(cat|val|date|ser)Ax$/.test(g.name)) {
      const sc = child(g, 'scaling');
      const lim = (k) => { const v = val(sc, k, null); return v === null ? null : num(v, null); };
      const title = child(g, 'title');
      const line = shapeStyle(child(g, 'spPr'), scheme).line;
      axes.push({
        id: val(g, 'axId', ''), cross: val(g, 'crossAx', ''), kind: g.name === 'valAx' ? 'val' : 'cat', date: g.name === 'dateAx', pos: val(g, 'axPos', 'l'), deleted: flag(g, 'delete'),
        min: lim('min'), max: lim('max'), log: num(val(sc, 'logBase', 0)), reverse: val(sc, 'orientation', 'minMax') === 'maxMin', major: num(val(g, 'majorUnit', 0)),
        title: title ? richText(title) : '', fmt: (child(g, 'numFmt') || { attrs: {} }).attrs.formatCode || '', grid: !!child(g, 'majorGridlines'),
        gridColor: css(parseColor(child(g, 'majorGridlines', 'spPr', 'ln', 'solidFill'), scheme)), line: line ? line.t === 'none' ? null : line.c : undefined,
        labels: val(g, 'tickLblPos', 'nextTo') !== 'none', style: textStyle(child(g, 'txPr'), scheme),
      });
    }
  }
  if (!groups.length) throw new Error('unknown chart type');
  const lg = child(chart, 'legend');
  let title = child(chart, 'title') ? richText(child(chart, 'title')) : '';
  // PowerPoint titles a single-series chart with the series name unless told not to.
  const all = groups.flatMap((g) => g.series);
  if (!title && all.length === 1 && !flag(chart, 'autoTitleDeleted') && (child(chart, 'title') || groups[0].type === 'pie')) title = all[0].name;
  const bg = shapeStyle(child(space, 'spPr'), scheme, media);
  return {
    title, titleStyle: textStyle(child(chart, 'title'), scheme), groups, axes, legend: lg ? val(lg, 'legendPos', 'r') : null, legendStyle: textStyle(child(lg, 'txPr'), scheme),
    bg: bg.fill, border: bg.line, style: textStyle(child(space, 'txPr'), scheme),
  };
}

// "Nice" axis limits and steps for a data range.
export function niceScale(min, max, count = 6, { zero = true } = {}) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) { min = 0; max = 1; }
  // Excel's rules: start at zero unless the data is a narrow band far from it,
  // and leave 5% of air above (and below) the data.
  const top = max, bottom = min;
  if (min === max) { if (min > 0) min = 0; else if (max < 0) max = 0; else max = 1; }
  const narrow = zero && min > 0 && (max - min) / max <= 0.1666, narrowNeg = zero && max < 0 && (max - min) / -min <= 0.1666;
  if (zero && min > 0 && !narrow) min = 0;
  if (zero && max < 0 && !narrowNeg) max = 0;
  const air = max - min;
  if (top > 0) max += air * 0.05;
  if (bottom < 0) min -= air * 0.05;
  if (narrow) min -= air / 2;
  if (narrowNeg) max += air / 2;
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * mag).find((s) => s >= raw - 1e-12) || mag * 10;
  const lo = Math.floor(min / step + 1e-9) * step;
  const hi = Math.ceil(max / step - 1e-9) * step;
  return { min: lo, max: hi, step };
}
