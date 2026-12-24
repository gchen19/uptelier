// The quick chart of the table viewer: chosen columns against one x column.
// Columns with very different ranges get a plot each, one above the other with
// the same x axis, never a second scale on one plot.
import { el } from './doc-ui.js';
import { niceStep } from './table-core.js';

// Eight-hue reference palette, first six slots, checked for colour blindness on
// this app's light and dark surfaces. A slot belongs to a column while it is shown.
const COLORS = { light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'], dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23'] };
export const MAX_SERIES = 6;

export function fmtNum(v, digits = 5) {
  if (!Number.isFinite(v)) return '–';
  if (v === 0) return '0';
  const a = Math.abs(v);
  if (a >= 1e15 || a < 1e-4) return v.toExponential(Math.min(3, digits - 1)).replace('e+', 'e');
  return Number(v.toPrecision(Math.max(digits, Math.ceil(Math.log10(a))))).toLocaleString('en-US', { maximumFractionDigits: 12 });
}
export function fmtTime(ms, span = 0) {
  if (!Number.isFinite(ms)) return '–';
  const s = new Date(ms).toISOString();
  if (span > 864e5 * 3) return s.slice(0, 10);
  if (span > 0 && span < 6e4) return s.slice(11, 23).replace(/\.?0+$/, '');
  return ms % 864e5 === 0 && !span ? s.slice(0, 10) : span ? s.slice(span > 864e5 ? 5 : 11, span < 36e5 ? 19 : 16).replace('T', ' ') : s.slice(0, 19).replace('T', ' ');
}
const TIME = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1e3, 2e3, 5e3, 1e4, 15e3, 3e4, 6e4, 12e4, 3e5, 6e5, 9e5, 18e5, 36e5, 72e5, 108e5, 216e5, 432e5, 864e5, 1728e5, 6048e5, 12096e5, 2592e6, 7776e6, 15552e6, 31536e6, 63072e6, 15768e7, 31536e7];
function ticks(lo, hi, n, time) {
  const raw = (hi - lo) / Math.max(1, n);
  const step = time ? TIME.find((t) => t >= raw) || TIME[TIME.length - 1] : niceStep(raw);
  const out = [];
  for (let k = Math.ceil(lo / step - 1e-9); k * step <= hi + step * 1e-9 && out.length < 50; k++) out.push(+(k * step).toPrecision(14));
  return { list: out, step };
}
const short = (v, step) => { const a = Math.abs(v); if (a >= 1e4 || (a && step < 1e-4)) { if (a < 1e15 && a >= 1e4) { const [d, u] = a >= 1e12 ? [1e12, 'T'] : a >= 1e9 ? [1e9, 'G'] : a >= 1e6 ? [1e6, 'M'] : [1e3, 'K']; return +(v / d).toPrecision(6) + u; } return v.toExponential().replace('e+', 'e'); } return String(+v.toPrecision(10)); };

export class QuickChart {
  constructor(body, { dark, name, onPick, signal }) {
    Object.assign(this, { body, dark, name, onPick });
    this.canvas = el('canvas', 'tb-plot');
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('role', 'img');
    this.tip = el('div', 'tb-tip');
    this.tip.hidden = true;
    body.append(this.canvas, this.tip);
    this.slots = new Map();
    this.hover = null;
    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(body);
    const o = { signal };
    const move = (e) => { const r = this.canvas.getBoundingClientRect(); this._point(e.clientX - r.left, e.clientY - r.top); };
    this.canvas.addEventListener('pointermove', move, o);
    this.canvas.addEventListener('pointerdown', move, o);
    this.canvas.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') this._point(null); }, o);
    this.canvas.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { if (this.hover != null) { e.preventDefault(); e.stopPropagation(); this._point(null); } return; }
      const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!d || !this.data || !this.data.series.length) return;
      e.preventDefault(); e.stopPropagation();
      const n = this.data.series[0].x.length;
      this.hover = Math.max(0, Math.min(n - 1, (this.hover == null ? (d > 0 ? -1 : n) : this.hover) + d * (e.shiftKey ? 10 : 1)));
      this.draw();
    }, o);
  }
  color(col) {
    if (!this.slots.has(col)) { const used = new Set(this.slots.values()); let i = 0; while (used.has(i)) i++; this.slots.set(col, i); }
    return COLORS[this.dark ? 'dark' : 'light'][this.slots.get(col) % MAX_SERIES];
  }
  keep(cols) { for (const c of [...this.slots.keys()]) if (!cols.includes(c)) this.slots.delete(c); }
  set(data) { this.data = data; this.hover = null; this.draw(); }
  dispose() { this.ro.disconnect(); this.canvas.remove(); this.tip.remove(); }

  // Columns share a plot when one scale serves them all.
  _groups() {
    const out = [];
    for (const s of this.data.series) {
      let lo = Infinity, hi = -Infinity;
      for (const v of s.y) if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
      s.lo = lo; s.hi = hi;
      if (!(hi >= lo)) { s.empty = true; continue; }
      const span = hi - lo || Math.abs(hi) || 1;
      const g = out.find((q) => { const a = Math.min(q.lo, lo), b = Math.max(q.hi, hi); return (b - a) <= 6 * Math.min(span, q.span); });
      if (g) { g.s.push(s); g.lo = Math.min(g.lo, lo); g.hi = Math.max(g.hi, hi); g.span = Math.min(g.span, span); } else out.push({ s: [s], lo, hi, span });
    }
    return out;
  }
  draw() {
    const r = this.body.getBoundingClientRect(), w = Math.floor(r.width), h = Math.floor(r.height);
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3), c = this.canvas;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); c.style.width = `${w}px`; c.style.height = `${h}px`; }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const st = getComputedStyle(this.body), v = (n) => st.getPropertyValue(n).trim();
    const ink = v('--text'), dim = v('--text-dim'), bg = v('--bg'), line = v('--border');
    g.fillStyle = bg; g.fillRect(0, 0, w, h);
    const font = (s, b) => `${b ? '600 ' : ''}${s}px ${st.fontFamily}`;
    g.textBaseline = 'middle';
    if (!this.data) return;
    const d = this.data, groups = this._groups();
    this.plots = [];
    if (!groups.length) { g.fillStyle = dim; g.font = font(14); g.textAlign = 'center'; g.fillText(d.series.length ? 'No numbers in this column' : 'Pick a column to draw', w / 2, h / 2); this.tip.hidden = true; return; }

    // x range, shared by all plots
    let x0 = Infinity, x1 = -Infinity;
    const bars = d.kind === 'bar', nx = bars ? d.labels.length : 0;
    if (bars) { x0 = 0; x1 = nx; } else for (const s of d.series) for (const q of s.x) if (Number.isFinite(q)) { if (q < x0) x0 = q; if (q > x1) x1 = q; }
    if (!(x1 > x0)) { x0 -= 0.5; x1 = x0 + 1; }
    if (d.kind === 'scatter' && !d.log) { const p = (x1 - x0) * 0.02; x0 -= p; x1 += p; }

    // Room for the widest y label
    g.font = font(11);
    const scales = groups.map((q) => { let lo = q.lo, hi = q.hi; if (bars) { lo = Math.min(0, lo); hi = Math.max(0, hi); } if (hi === lo) { const p = Math.abs(hi) * 0.1 || 1; lo -= p; hi += p; } const ph = h / groups.length; const t = ticks(lo, hi, Math.max(2, Math.floor(ph / 46)), false); lo = Math.min(lo, Math.floor(lo / t.step + 1e-9) * t.step); hi = Math.max(hi, Math.ceil(hi / t.step - 1e-9) * t.step); return { lo, hi, ...ticks(lo, hi, (hi - lo) / t.step, false), step: t.step }; });
    const left = Math.min(w * 0.3, Math.max(...scales.flatMap((s) => s.list.map((q) => g.measureText(short(q, s.step)).width))) + 16);
    const right = w - 14, headH = 26, footH = 40;
    const each = (h - footH) / groups.length;
    const l0 = Math.log(x0), l1 = Math.log(x1), log = d.log && x0 > 0;
    const X = (q) => left + (log ? (Math.log(q) - l0) / (l1 - l0) : (q - x0) / (x1 - x0)) * (right - left);

    groups.forEach((q, gi) => {
      const top = gi * each + headH, bottom = (gi + 1) * each - 6, s = scales[gi];
      const Y = (val) => bottom - ((val - s.lo) / (s.hi - s.lo)) * (bottom - top);
      this.plots.push({ q, top, bottom, Y });
      // Legend: names in text ink beside a key in the series colour
      g.textAlign = 'left';
      let lx = left;
      for (const ser of q.s) {
        const label = this._fit(g, this.name(ser.col), Math.max(60, (right - left) / q.s.length - 26), font(12, true));
        g.fillStyle = this.color(ser.col);
        if (bars) this._round(g, lx, top - 17, 10, 10, 2); else if (d.kind === 'scatter') { g.beginPath(); g.arc(lx + 5, top - 12, 4, 0, 7); g.fill(); } else g.fillRect(lx, top - 13, 14, 2);
        g.font = font(12, true); g.fillStyle = ink; g.fillText(label, lx + 18, top - 12);
        lx += g.measureText(label).width + 36;
      }
      g.font = font(11); g.textAlign = 'right'; g.lineWidth = 1;
      for (const t of s.list) { const y = Math.round(Y(t)) + 0.5; g.strokeStyle = line; g.globalAlpha = t === 0 ? 1 : 0.6; g.beginPath(); g.moveTo(left, y); g.lineTo(right, y); g.stroke(); g.globalAlpha = 1; g.fillStyle = dim; g.fillText(short(t, s.step), left - 7, y); }
      g.save(); g.beginPath(); g.rect(left - 5, top - 5, right - left + 10, bottom - top + 10); g.clip();
      q.s.forEach((ser, k) => {
        g.fillStyle = g.strokeStyle = this.color(ser.col);
        if (bars) {
          const band = (right - left) / nx, bw = Math.max(1, Math.min(24, (band * 0.76 - 2 * (q.s.length - 1)) / q.s.length)), group = bw * q.s.length + 2 * (q.s.length - 1), z = Y(Math.max(s.lo, 0));
          ser.y.forEach((val, i) => { if (!Number.isFinite(val)) return; const y = Y(val), x = left + band * (ser.row[i] + 0.5) - group / 2 + k * (bw + 2); g.globalAlpha = this.hover == null || this.hover === i ? 1 : 0.55; this._bar(g, x, z, bw, y); });
          g.globalAlpha = 1;
        } else if (d.kind === 'scatter') {
          const rad = ser.x.length > 1500 ? 2 : 4;
          g.globalAlpha = ser.x.length > 300 ? 0.6 : 0.9;
          for (let i = 0; i < ser.x.length; i++) if (Number.isFinite(ser.x[i]) && Number.isFinite(ser.y[i])) { g.beginPath(); g.arc(X(ser.x[i]), Y(ser.y[i]), rad, 0, 7); g.fill(); }
          g.globalAlpha = 1;
        } else {
          g.lineWidth = 2; g.lineJoin = g.lineCap = 'round';
          g.beginPath();
          let pen = false, single = [];
          for (let i = 0; i < ser.x.length; i++) {
            const a = ser.x[i], b = ser.y[i];
            if (!Number.isFinite(a) || !Number.isFinite(b)) { pen = false; continue; }
            if (pen) g.lineTo(X(a), Y(b)); else { g.moveTo(X(a), Y(b)); if (!Number.isFinite(ser.y[i + 1])) single.push(i); }
            pen = true;
          }
          g.stroke();
          for (const i of single) { g.beginPath(); g.arc(X(ser.x[i]), Y(ser.y[i]), 3, 0, 7); g.fill(); } // a lone value between gaps
          if (ser.x.length <= 40) for (let i = 0; i < ser.x.length; i++) if (Number.isFinite(ser.y[i])) this._dot(g, X(ser.x[i]), Y(ser.y[i]), 4, bg);
        }
      });
      g.restore();
    });

    // x axis
    const base = groups.length * each;
    g.font = font(11); g.fillStyle = dim; g.textAlign = 'center';
    if (bars) {
      const band = (right - left) / nx, widest = Math.max(...d.labels.map((t) => g.measureText(t).width));
      const flat = widest < band - 6, every = flat ? 1 : Math.max(1, Math.ceil(14 / band));
      d.labels.forEach((t, i) => {
        if (i % every) return;
        const x = left + band * (i + 0.5);
        if (flat) { g.fillText(t, x, base + 6); return; }
        g.save(); g.translate(x + 2, base + 2); g.rotate(-0.6); g.textAlign = 'right'; g.fillText(this._fit(g, t, 58, g.font), 0, 0); g.restore();
      });
    } else {
      const time = d.xType === 'date', span = x1 - x0;
      const t = ticks(x0, x1, Math.max(2, Math.floor((right - left) / (time ? 84 : 54))), time);
      if (log) {
        const dec = Math.log10(x1 / x0), every = Math.max(1, Math.ceil(dec / Math.max(2, (right - left) / 48)));
        t.list = [];
        for (let e = Math.floor(Math.log10(x0)); e <= Math.log10(x1) + 1e-9; e++) for (const m of every > 1 || dec > (right - left) / 130 ? [1] : [1, 2, 5]) { const q = +(m * 10 ** e).toPrecision(12); if (q >= x0 * 0.999 && q <= x1 * 1.001 && !(e % every)) t.list.push(q); }
        t.step = x0;
      }
      let last = -Infinity;
      for (const q of t.list) { const s = time ? fmtTime(q, span) : short(q, t.step), hw = g.measureText(s).width / 2, x = Math.max(left + hw - 6, Math.min(right + 12 - hw, X(q))); if (x - hw < last + 8) continue; g.fillText(s, x, base + 7); last = x + hw; }
      g.fillText(this._fit(g, d.xName, right - left, font(11)), (left + right) / 2, base + 26);
    }
    this._geom = { left, right, X, base, bars, nx };
    this._hover(g, { ink, dim, bg, line });
    c.setAttribute('aria-label', `Chart of ${d.series.map((s) => this.name(s.col)).join(', ')} by ${d.xName}`);
  }
  _point(px) {
    if (!this.data || !this._geom || !this.data.series.length) return;
    let next = null;
    const { left, right, X, bars, nx } = this._geom, s = this.data.series[0];
    if (px !== null && px > left - 20 && px < right + 20) {
      if (bars) next = Math.max(0, Math.min(nx - 1, Math.floor(((px - left) / (right - left)) * nx)));
      else { let best = Infinity; for (let i = 0; i < s.x.length; i++) { const e = Math.abs(X(s.x[i]) - px); if (e < best) { best = e; next = i; } } }
    }
    if (next !== this.hover) { this.hover = next; this.draw(); }
  }
  _hover(g, col) {
    const i = this.hover, d = this.data, tip = this.tip;
    if (i == null || !d.series[0] || i >= d.series[0].x.length) { tip.hidden = true; return; }
    const { left, right, X, base, bars, nx } = this._geom, s0 = d.series[0];
    const x = bars ? left + ((right - left) / nx) * (i + 0.5) : X(s0.x[i]);
    if (!bars) { g.strokeStyle = col.dim; g.lineWidth = 1; g.beginPath(); g.moveTo(Math.round(x) + 0.5, 20); g.lineTo(Math.round(x) + 0.5, base - 6); g.stroke(); }
    // Every column's value at this x (slices of a long series keep their own points)
    const xv = s0.x[i], rows = [];
    for (const s of d.series) {
      let k = i;
      if (!bars && s.x[i] !== xv) { let best = Infinity; for (let j = 0; j < s.x.length; j++) { const e = Math.abs(s.x[j] - xv); if (e < best) { best = e; k = j; } } }
      rows.push([s, k]);
      const p = this.plots.find((q) => q.q.s.includes(s));
      if (p && !bars && Number.isFinite(s.y[k])) { g.fillStyle = this.color(s.col); this._dot(g, X(s.x[k]), p.Y(s.y[k]), 5, col.bg); }
    }
    tip.replaceChildren(el('div', 'tb-tip-x', bars ? d.labels[i] : d.xType === 'date' ? fmtTime(xv) : d.xType === 'row' ? `Row ${xv.toLocaleString('en-US')}` : `${d.xName} ${fmtNum(xv, 7)}`));
    for (const [s, k] of rows) { const r = el('div', 'tb-tip-row'), key = el('i'); key.style.background = this.color(s.col); r.append(key, el('b', '', fmtNum(s.y[k], 6)), el('span', '', this.name(s.col))); tip.append(r); }
    tip.hidden = false;
    const w = this.body.clientWidth, tw = tip.offsetWidth;
    tip.style.left = `${Math.max(4, Math.min(w - tw - 4, x + (x + tw + 16 > w ? -tw - 12 : 12)))}px`;
    tip.style.top = `${Math.max(4, this.plots[0].top + 4)}px`;
  }
  _fit(g, t, w, f) { g.font = f; if (g.measureText(t).width <= w) return t; let n = t.length; while (n > 1 && g.measureText(`${t.slice(0, n)}…`).width > w) n--; return `${t.slice(0, n)}…`; }
  _dot(g, x, y, r, ring) { const f = g.fillStyle; g.beginPath(); g.arc(x, y, r + 2, 0, 7); g.fillStyle = ring; g.fill(); g.beginPath(); g.arc(x, y, r, 0, 7); g.fillStyle = f; g.fill(); }
  _round(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.fill(); }
  // From the baseline z to y: rounded at the data end only
  _bar(g, x, z, w, y) { const up = y < z, h = Math.abs(z - y), r = Math.min(4, w / 2, h); const e = up ? r : -r; g.beginPath(); g.moveTo(x, z); g.lineTo(x, y + e); g.quadraticCurveTo(x, y, x + r, y); g.lineTo(x + w - r, y); g.quadraticCurveTo(x + w, y, x + w, y + e); g.lineTo(x + w, z); g.closePath(); g.fill(); }
}
