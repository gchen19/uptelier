// The chart of the plot viewer: stacked panes over one shared x axis, on one
// canvas, with cursors. Each pane has a single y scale (volts and amps, or dB
// and degrees, never share one).
//
//   const c = new Chart(host, { onCursors, onView, cursorNames, snap, maxCursors })
//   c.setData({ xs, runs, steps, sorted, x: { name, unit, time }, logX })
//   c.setPanes([{ id, title, unit, log, floor, traces: [{ key, label, slot, y }] }])
//
// Fingers: one finger moves the cursor (or pans once zoomed in), two fingers
// zoom along the way they are spread, a double tap fits. Mouse: wheel zooms x,
// over the y axis or with Shift it zooms y; drag pans or moves a cursor.
import { MinMax, dateLabel, dateTicks, linLabels, linTicks, logLabel, logTicks, lowerBound, valueAt } from './plot-math.js';

// Eight hues in a fixed order, checked for colour-blind separation against the
// backgrounds of every theme (light and dark are separate steps).
const PALETTE = {
  light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
  dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
};
export const SLOTS = 8;
// One hue, light to dark, for the ordered runs of a .step.
const RAMP = {
  light: ['#84b9f3', '#519ced', '#257de0', '#1b64be', '#0f4a96', '#0e3d7e'],
  dark: ['#cce3fd', '#9dc8f7', '#6aabf1', '#338ced', '#2370cd', '#1757ac'],
};
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
function ramp(list, t) {
  const p = Math.max(0, Math.min(1, t)) * (list.length - 1), i = Math.min(list.length - 2, Math.floor(p)), f = p - i;
  const a = hex(list[i]), b = hex(list[i + 1]);
  return `rgb(${a.map((v, k) => Math.round(v + (b[k] - v) * f)).join(',')})`;
}

// The colours of the theme in use, read from the page so every theme fits.
export function themeOf(el) {
  const s = getComputedStyle(el);
  const v = (n) => s.getPropertyValue(n).trim();
  const t = { bg: v('--bg') || '#111', text: v('--text') || '#eee', dim: v('--text-dim') || '#999', border: v('--border') || '#444', surface: v('--surface') || '#222', accent: v('--accent-hub') || '#4a9eff' };
  const [r, g, b] = /^#[0-9a-f]{6}$/i.test(t.bg) ? hex(t.bg) : [0, 0, 0];
  t.dark = r * 0.3 + g * 0.59 + b * 0.11 < 128;
  t.series = PALETTE[t.dark ? 'dark' : 'light'];
  t.ramp = RAMP[t.dark ? 'dark' : 'light'];
  t.font = s.fontFamily || 'sans-serif';
  t.px = Math.max(10, Math.min(18, (parseFloat(v('--ui-scale')) || 1) * 11));
  return t;
}
export const runColor = (theme, i, n) => ramp(theme.ramp, n > 1 ? i / (n - 1) : 0.5);
// Redraw when the theme changes under an open viewer.
export function onTheme(fn) {
  const mo = new MutationObserver(fn);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
  return () => mo.disconnect();
}

// "Time (ms)", but "V(out) [V]"
const withUnit = (name, unit) => (name && unit ? (name.includes('(') ? `${name} [${unit}]` : `${name} (${unit})`) : name || unit);

export class Chart {
  constructor(host, { onCursors, onView, cursorNames = ['1', '2', '3', '4'], snap = false } = {}) {
    this.host = host;
    this.onCursors = onCursors || (() => {});
    this.onView = onView || (() => {});
    this.names = cursorNames;
    this.snap = snap;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'plot-canvas';
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('role', 'img');
    host.appendChild(this.canvas);
    this.tip = document.createElement('div');
    this.tip.className = 'plot-tip';
    this.tip.hidden = true;
    host.appendChild(this.tip);
    this.g = this.canvas.getContext('2d');
    this.panes = [];
    this.yr = {};       // pane id -> [lo, hi] the user set; absent = fits the data
    this.xr = null;     // [lo, hi] on screen; null = everything
    this.cursors = [];  // [{ x }]
    this.active = 0;
    this.focus = null;  // key of the highlighted trace
    this.run = -1;      // the picked run, -1 = all
    this.mm = new WeakMap();
    this.ac = new AbortController();
    this.theme = themeOf(host);
    this.offTheme = onTheme(() => { this.theme = themeOf(host); this.render(); });
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.events();
    this.resize();
  }

  // ---- data ---------------------------------------------------------------
  setData({ xs, runs, sorted = true, steps = false, x, logX = false }) {
    this.xs = xs; this.runs = runs; this.sorted = sorted; this.steps = steps; this.x = x;
    let lo = Infinity, hi = -Infinity, pos = Infinity;
    for (let i = 0; i < xs.length; i++) { const v = xs[i]; if (v < lo) lo = v; if (v > hi) hi = v; if (v > 0 && v < pos) pos = v; }
    if (!(hi >= lo)) { lo = 0; hi = 1; }
    if (hi === lo) { const m = Math.abs(lo) || 1; lo -= m * 0.05; hi += m * 0.05; }
    this.full = [lo, hi];
    this.posMin = pos;
    this.xr = null; this.yr = {}; this.cursors = []; this.run = -1;
    this.setLogX(logX);
  }
  canLogX() { return !this.x.time && this.full[1] > 0 && Number.isFinite(this.posMin) && this.posMin < this.full[1]; }
  setLogX(on) { this.logX = on && this.canLogX(); this.xr = null; this.render(); }
  setPanes(panes) {
    const ids = new Set(panes.map((p) => p.id));
    for (const k of Object.keys(this.yr)) if (!ids.has(k)) delete this.yr[k];
    this.panes = panes;
    this.render();
  }
  minmax(y) { let m = this.mm.get(y); if (!m) { m = new MinMax(y); this.mm.set(y, m); } return m; }

  // ---- scales -------------------------------------------------------------
  bounds() { return this.logX ? [this.posMin, this.full[1]] : this.full; }
  range() { return this.xr || this.bounds(); }
  _t(v) { return this.logX ? Math.log10(v) : v; }
  _i(v) { return this.logX ? 10 ** v : v; }
  xPx(v) { const [a, b] = this.range(), ta = this._t(a); return this.L + ((this._t(v) - ta) / (this._t(b) - ta)) * this.pw; }
  xAt(px) { const [a, b] = this.range(), ta = this._t(a); return this._i(ta + ((px - this.L) / this.pw) * (this._t(b) - ta)); }
  setRange(a, b) {
    const [lo, hi] = this.bounds().map((v) => this._t(v)), w = hi - lo;
    let ta = this._t(a), tb = this._t(b);
    const min = w * 1e-7;
    if (!(tb - ta > min)) { const c = (ta + tb) / 2; ta = c - min / 2; tb = c + min / 2; }
    if (tb - ta >= w * 0.9999) this.xr = null;
    else {
      if (ta < lo) { tb += lo - ta; ta = lo; }
      if (tb > hi) { ta -= tb - hi; tb = hi; }
      this.xr = [this._i(ta), this._i(tb)];
    }
    this.render();
  }
  zoomX(px, k) {
    const [a, b] = this.range().map((v) => this._t(v)), c = this._t(this.xAt(px));
    this.setRange(this._i(c - (c - a) / k), this._i(c + (b - c) / k));
  }
  panX(dx) {
    if (!this.xr) return;
    const [a, b] = this.xr.map((v) => this._t(v)), d = (-dx / this.pw) * (b - a);
    this.setRange(this._i(a + d), this._i(b + d));
  }
  paneAt(py) { return this.boxes.find((b) => py >= b.top - 6 && py <= b.top + b.h + 6) || this.boxes[this.boxes.length - 1]; }
  zoomY(box, py, k) {
    const f = box.pane.log ? Math.log10 : (v) => v, g = box.pane.log ? (v) => 10 ** v : (v) => v;
    const a = f(box.lo), b = f(box.hi), c = b - ((py - box.top) / box.h) * (b - a);
    const lo = c - (c - a) / k, hi = c + (b - c) / k;
    if (!(hi - lo > 1e-14 * Math.max(Math.abs(lo), Math.abs(hi))) || !Number.isFinite(hi - lo)) return;
    this.yr[box.pane.id] = [g(lo), g(hi)];
    this.render();
  }
  panY(box, dy) {
    const r = this.yr[box.pane.id];
    if (!r) return;
    const f = box.pane.log ? Math.log10 : (v) => v, g = box.pane.log ? (v) => 10 ** v : (v) => v;
    const d = (dy / box.h) * (f(r[1]) - f(r[0]));
    this.yr[box.pane.id] = [g(f(r[0]) + d), g(f(r[1]) + d)];
    this.render();
  }
  zoomed() { return !!this.xr || Object.keys(this.yr).length > 0; }
  fit() { this.xr = null; this.yr = {}; this.render(); }

  // Runs to draw: the picked one alone counts for scaling and readouts.
  shownRuns() { return this.run >= 0 && this.runs[this.run] ? [this.run] : this.runs.map((_, i) => i); }
  // Sample range of run r on screen, with one neighbour each side.
  slice(r, pad = 1) {
    const [s, e] = this.runs[r];
    if (!this.sorted || (!this.xr && !this.logX)) return [s, e];
    const [a, b] = this.range();
    const down = e - s > 1 && this.xs[e - 1] < this.xs[s];
    const i = lowerBound(this.xs, down ? b : a, s, e);
    let j = lowerBound(this.xs, down ? a : b, i, e);
    if (j < e && this.xs[j] === (down ? a : b)) j++;
    return [Math.max(s, i - pad), Math.min(e, j + pad)];
  }
  // Min and max of a trace on screen. -> [lo, hi] (Infinity, -Infinity if none)
  extent(y, log = false, runs = this.shownRuns()) {
    let lo = Infinity, hi = -Infinity;
    const m = this.minmax(y);
    for (const r of runs) {
      let [s, e] = this.slice(r, 0);
      if (s >= e) [s, e] = this.slice(r, 1);
      if (log) { for (let i = s; i < e; i++) if (y[i] > 0) { if (y[i] < lo) lo = y[i]; if (y[i] > hi) hi = y[i]; } } else {
        const [a, b] = m.range(s, e);
        if (a < lo) lo = a; if (b > hi) hi = b;
      }
    }
    return [lo, hi];
  }
  _autoY(p) {
    let lo = Infinity, hi = -Infinity;
    for (const t of p.traces) { const [a, b] = this.extent(t.y, p.log); if (a < lo) lo = a; if (b > hi) hi = b; }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return p.log ? [0.1, 10] : [-1, 1];
    // One deep null must not flatten everything else.
    if (p.floor && lo < hi - p.floor) lo = hi - p.floor;
    if (p.log) { if (lo === hi) return [lo / 2, hi * 2]; const k = (hi / lo) ** 0.05; return [lo / k, hi * k]; }
    const tiny = Math.max(Math.abs(lo), Math.abs(hi)) * 1e-9 || 1e-15;
    if (hi - lo < tiny) { const m = Math.abs(hi) * 0.1 || 1; return [lo - m, hi + m]; }
    const pad = (hi - lo) * 0.07;
    return [lo - pad, hi + pad];
  }

  // ---- drawing ------------------------------------------------------------
  resize() {
    const w = Math.max(1, this.host.clientWidth), h = Math.max(1, this.host.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (w !== this.w || h !== this.h || dpr !== this.dpr) {
      this.w = w; this.h = h; this.dpr = dpr;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.canvas.style.width = `${w}px`;
      this.canvas.style.height = `${h}px`;
    }
    this.render();
  }
  render() { if (!this.raf && !this.dead) this.raf = requestAnimationFrame(() => { this.raf = 0; this.paint(); }); }
  layout(g) {
    const px = this.theme.px;
    const top = Math.round(px * 1.5), gap = Math.round(px * 1.5 + 8), foot = Math.round(px * 2.9);
    const n = Math.max(1, this.panes.length);
    const ph = Math.max(24, (this.h - top - foot - gap * (n - 1)) / n);
    this.boxes = this.panes.map((pane, i) => {
      const [lo, hi] = this.yr[pane.id] || this._autoY(pane);
      const box = { pane, lo, hi, top: top + i * (ph + gap), h: ph };
      if (pane.log) {
        const t = logTicks(lo, hi, ph);
        box.ticks = t.major; box.minor = t.minor; box.labels = t.major.map((v) => logLabel(v, pane.unit)); box.prefix = '';
      } else {
        const t = linTicks(lo, hi, Math.min(9, Math.max(2, ph / (px * 2.8))), pane.unit);
        const l = linLabels(t, pane.unit);
        box.ticks = t.ticks; box.minor = []; box.labels = l.labels; box.prefix = l.prefix;
      }
      return box;
    });
    let wide = 0;
    for (const b of this.boxes) for (const s of b.labels) wide = Math.max(wide, g.measureText(s).width);
    this.L = Math.round(Math.max(30, wide + 12));
    this.pw = Math.max(20, this.w - this.L - 12);
  }
  yPx(b, v) {
    if (b.pane.log) { const a = Math.log10(b.lo); return b.top + b.h - ((Math.log10(v) - a) / (Math.log10(b.hi) - a)) * b.h; }
    return b.top + b.h - ((v - b.lo) / (b.hi - b.lo)) * b.h;
  }
  paint() {
    if (this.dead || !this.xs) return;
    const g = this.g, T = this.theme;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.fillStyle = T.bg;
    g.fillRect(0, 0, this.w, this.h);
    g.font = `${T.px}px ${T.font}`;
    this.layout(g);
    this.axes(g);
    for (const b of this.boxes) {
      g.save();
      g.beginPath(); g.rect(this.L, b.top, this.pw, b.h); g.clip();
      const last = b.pane.traces.filter((t) => t.key === this.focus);
      for (const t of [...b.pane.traces.filter((x) => x.key !== this.focus), ...last]) this.line(g, b, t);
      g.restore();
    }
    this.marks(g);
    this.canvas.setAttribute('aria-label', this.describe());
  }
  xTicks() {
    const [a, b] = this.range(), px = this.theme.px;
    if (this.x.time) { const t = dateTicks(a, b, this.pw / (px * 7)); return { ticks: t.ticks, labels: t.ticks.map((v) => dateLabel(v, t.step)), minor: [], prefix: '' }; }
    if (this.logX) {
      const t = logTicks(a, b, this.pw);
      if (t.step) { const l = linLabels({ step: t.step, ticks: t.major }, this.x.unit); return { ticks: t.major, labels: l.labels, minor: [], prefix: l.prefix }; }
      return { ticks: t.major, labels: t.major.map((v) => logLabel(v, this.x.unit)), minor: t.minor, prefix: '' };
    }
    // Zoomed far in, labels grow longer: give them fewer slots.
    let t = linTicks(a, b, Math.max(2, this.pw / (px * 6)));
    let l = linLabels(t, this.x.unit);
    if (Math.max(...l.labels.map((s) => s.length), 0) > 8) { t = linTicks(a, b, Math.max(1, this.pw / (px * 10))); l = linLabels(t, this.x.unit); }
    return { ticks: t.ticks, labels: l.labels, minor: [], prefix: l.prefix };
  }
  axes(g) {
    const T = this.theme, px = T.px;
    const xt = this.xTicks();
    g.lineWidth = 1;
    const v = (x, b) => { const p = Math.round(this.xPx(x)) + 0.5; g.moveTo(p, b.top); g.lineTo(p, b.top + b.h); };
    const h = (y, b) => { const p = Math.round(this.yPx(b, y)) + 0.5; g.moveTo(this.L, p); g.lineTo(this.L + this.pw, p); };
    for (const b of this.boxes) {
      g.strokeStyle = T.border;
      if (xt.minor.length || b.minor.length) {
        g.globalAlpha = 0.35; g.beginPath();
        for (const x of xt.minor) v(x, b);
        for (const y of b.minor) h(y, b);
        g.stroke();
      }
      g.globalAlpha = 0.8; g.beginPath();
      for (const x of xt.ticks) v(x, b);
      for (const y of b.ticks) h(y, b);
      g.stroke();
      g.globalAlpha = 1;
      // Zero and the frame's foot a little stronger than the grid.
      g.strokeStyle = T.dim; g.globalAlpha = 0.7; g.beginPath();
      if (!b.pane.log && b.lo < 0 && b.hi > 0) h(0, b);
      g.moveTo(this.L, Math.round(b.top + b.h) + 0.5); g.lineTo(this.L + this.pw, Math.round(b.top + b.h) + 0.5);
      g.stroke(); g.globalAlpha = 1;

      g.fillStyle = T.dim;
      g.textAlign = 'right'; g.textBaseline = 'middle';
      b.ticks.forEach((y, i) => { const p = this.yPx(b, y); if (p > b.top - 1 && p < b.top + b.h + 1) g.fillText(b.labels[i], this.L - 6, p); });
      g.textAlign = 'left'; g.textBaseline = 'alphabetic';
      g.fillStyle = T.text;
      const unit = b.pane.unit ? `${b.prefix}${b.pane.unit}` : b.prefix;
      const title = withUnit(b.pane.title, unit);
      g.fillText(title, this.L, b.top - Math.round(px * 0.55));
    }
    const base = this.boxes.length ? this.boxes[this.boxes.length - 1] : { top: 0, h: 0 };
    const y0 = base.top + base.h + px * 1.35;
    g.fillStyle = T.dim;
    let end = -Infinity;
    xt.ticks.forEach((x, i) => {
      const w = g.measureText(xt.labels[i]).width;
      const p = Math.max(2, Math.min(this.w - w - 2, this.xPx(x) - w / 2));
      if (p < end + 8) return;
      g.fillText(xt.labels[i], p, y0);
      end = p + w;
    });
    const unit = this.x.unit ? `${xt.prefix}${this.x.unit}` : xt.prefix;
    const title = withUnit(this.x.name, unit);
    g.fillStyle = T.text;
    g.textAlign = 'center';
    g.fillText(title, this.L + this.pw / 2, y0 + px * 1.3, this.pw);
    g.textAlign = 'left';
  }
  colorOf(t, r = 0) {
    const T = this.theme;
    return this.steps && this.byRun && this.run < 0 ? runColor(T, r, this.runs.length) : T.series[t.slot % SLOTS];
  }
  line(g, b, t) {
    const dimmed = this.focus && this.focus !== t.key;
    const all = this.steps && this.run >= 0 ? this.runs.map((_, i) => i).filter((i) => i !== this.run).concat(this.run) : this.runs.map((_, i) => i);
    g.lineJoin = 'round';
    g.lineWidth = this.focus === t.key ? 2.6 : 1.8;
    for (const r of all) {
      const back = this.steps && this.run >= 0 && r !== this.run;
      g.strokeStyle = back ? this.theme.dim : this.colorOf(t, r);
      g.globalAlpha = back ? 0.25 : dimmed ? 0.25 : 1;
      this.curve(g, b, t.y, r);
    }
    g.globalAlpha = 1;
  }
  curve(g, b, y, r) {
    const [s, e] = this.slice(r);
    const n = e - s, xs = this.xs;
    if (n <= 0) return;
    const limit = b.h * 50; // far outside the pane: enough for the slope, safe for canvas
    const Y = (v) => { const p = this.yPx(b, v) - b.top; return b.top + Math.max(-limit, Math.min(limit, p)); };
    g.beginPath();
    let pen = false;
    if (!this.sorted || n <= this.pw * 4) {
      const skip = this.sorted ? 1 : Math.max(1, Math.ceil(n / 200000));
      let single = -1;
      for (let i = s; i < e; i += skip) {
        const v = y[i], x = xs[i];
        if (!Number.isFinite(v) || !Number.isFinite(x) || (b.pane.log && v <= 0) || (this.logX && x <= 0)) { pen = false; continue; }
        const px = this.xPx(x), py = Y(v);
        if (pen) { g.lineTo(px, py); single = -1; } else { g.moveTo(px, py); pen = true; single = i; }
      }
      g.stroke();
      // Few enough samples to tell apart: show where they are.
      if (n <= 2 || single >= 0 || n < this.pw / 24) {
        g.fillStyle = g.strokeStyle;
        for (let i = s; i < e; i++) if (Number.isFinite(y[i]) && !(b.pane.log && y[i] <= 0)) { g.beginPath(); g.arc(this.xPx(xs[i]), Y(y[i]), 2.4, 0, 7); g.fill(); }
      }
      return;
    }
    // More samples than pixels: the min-max band of each column keeps every spike.
    const m = this.minmax(y);
    const down = xs[e - 1] < xs[s];
    let i = s;
    const c0 = Math.floor(this.xPx(down ? xs[e - 1] : xs[s])), c1 = Math.ceil(this.xPx(down ? xs[s] : xs[e - 1]));
    const from = Math.max(this.L - 1, c0), to = Math.min(this.L + this.pw + 1, c1);
    for (let k = 0; k <= to - from; k++) {
      const c = down ? to - k : from + k;
      const j = lowerBound(xs, this.xAt(down ? c : c + 1), i, e);
      if (j <= i) continue;
      let [lo, hi] = m.range(i, j);
      if (b.pane.log && lo <= 0) { lo = Infinity; for (let q = i; q < j; q++) if (y[q] > 0 && y[q] < lo) lo = y[q]; }
      if (lo <= hi) {
        const a = Y(lo), z = Y(hi), rising = y[i] <= y[j - 1];
        if (pen) g.lineTo(c + 0.5, rising ? a : z); else { g.moveTo(c + 0.5, rising ? a : z); pen = true; }
        g.lineTo(c + 0.5, rising ? z : a);
      } else pen = false;
      i = j;
    }
    g.stroke();
  }
  // Values under x for every trace and shown run. -> [{ pane, trace, run, x, y }]
  valuesAt(x) {
    const out = [];
    for (const b of this.panes) for (const t of b.traces) for (const r of this.shownRuns()) {
      const v = this.sorted ? valueAt(this.xs, t.y, this.runs[r], x, this.snap) : null;
      if (v) out.push({ pane: b, trace: t, run: r, x: v.x, y: v.y });
    }
    return out;
  }
  marks(g) {
    const T = this.theme, px = T.px;
    this.flags = [];
    const vline = (p) => { g.beginPath(); for (const b of this.boxes) { g.moveTo(p, b.top); g.lineTo(p, b.top + b.h); } g.stroke(); };
    const dots = (x) => {
      if (this.shownRuns().length > 24) return;
      for (const b of this.boxes) for (const t of b.pane.traces) for (const r of this.shownRuns()) {
        const v = this.sorted && valueAt(this.xs, t.y, this.runs[r], x, this.snap);
        if (!v || !Number.isFinite(v.y) || (b.pane.log && v.y <= 0)) continue;
        const py = this.yPx(b, v.y);
        if (py < b.top - 1 || py > b.top + b.h + 1) continue;
        g.beginPath(); g.arc(this.xPx(v.x), py, 4, 0, 7);
        g.fillStyle = this.colorOf(t, r); g.fill();
        g.lineWidth = 2; g.strokeStyle = T.bg; g.stroke();
      }
    };
    if (this.hover !== null && this.hover !== undefined && !this.drag) {
      const p = Math.round(this.xPx(this.hover)) + 0.5;
      g.strokeStyle = T.dim; g.lineWidth = 1; vline(p); dots(this.hover);
    }
    const order = this.cursors.map((_, i) => i).sort((a, b) => (a === this.active) - (b === this.active));
    for (const i of order) {
      const p = Math.round(this.xPx(this.cursors[i].x)) + 0.5;
      if (p < this.L - 1 || p > this.L + this.pw + 1) continue;
      const on = i === this.active;
      g.strokeStyle = on ? T.accent : T.text; g.lineWidth = on ? 1.5 : 1; g.globalAlpha = on ? 1 : 0.7;
      vline(p);
      g.globalAlpha = 1;
      dots(this.cursors[i].x);
      const w = Math.max(px * 1.6, g.measureText(this.names[i]).width + 10), h = px * 1.5;
      const top = this.boxes[0].top - h - 1 < 0 ? 0 : this.boxes[0].top - h - 1;
      const x = Math.max(this.L, Math.min(this.L + this.pw - w, p - w / 2));
      g.fillStyle = on ? T.accent : T.text;
      g.beginPath();
      if (g.roundRect) g.roundRect(x, top, w, h, 4); else g.rect(x, top, w, h);
      g.fill();
      g.fillStyle = T.bg; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(this.names[i], x + w / 2, top + h / 2 + 0.5);
      g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    }
  }
  describe() {
    const n = this.panes.reduce((s, p) => s + p.traces.length, 0);
    return `Chart with ${this.panes.map((p) => p.title).join(' and ')} against ${this.x.name}, ${n} curves. Arrow keys move the cursor, plus and minus zoom, 0 fits.`;
  }

  // ---- cursors ------------------------------------------------------------
  clampX(x) { const [a, b] = this.bounds(); return Math.max(a, Math.min(b, x)); }
  snapX(x) {
    if (!this.snap || !this.sorted) return x;
    let best = null;
    for (const r of this.shownRuns()) { const v = valueAt(this.xs, this.xs, this.runs[r], x, true); if (v && (best === null || Math.abs(v.x - x) < Math.abs(best - x))) best = v.x; }
    return best === null ? x : best;
  }
  setCursor(i, x) {
    if (!Number.isFinite(x)) return;
    this.active = Math.min(i, this.cursors.length);
    this.cursors[this.active] = { x: this.snapX(this.clampX(x)) };
    this.render();
    this.onCursors();
  }
  addCursor() {
    if (this.cursors.length >= this.names.length) return false;
    // A free spot: the widest gap between what is there and the edges.
    const at = [0, ...this.cursors.map((c) => (this.xPx(c.x) - this.L) / this.pw).filter((f) => f > 0 && f < 1).sort((a, b) => a - b), 1];
    let best = 0.5, wide = 0;
    for (let i = 1; i < at.length; i++) if (at[i] - at[i - 1] > wide + 1e-6) { wide = at[i] - at[i - 1]; best = (at[i] + at[i - 1]) / 2; }
    this.setCursor(this.cursors.length, this.xAt(this.L + best * this.pw));
    return true;
  }
  removeCursor(i) {
    this.cursors.splice(i, 1);
    this.active = Math.max(0, Math.min(this.active, this.cursors.length - 1));
    this.render();
    this.onCursors();
  }
  // Bring a cursor set by typing or by a peak search into view.
  reveal(x) {
    if (!this.xr) return;
    const p = this.xPx(x);
    if (p >= this.L && p <= this.L + this.pw) return;
    const [a, b] = this.xr.map((v) => this._t(v)), c = this._t(x), w = b - a;
    this.setRange(this._i(c - w / 2), this._i(c + w / 2));
  }

  // ---- input --------------------------------------------------------------
  events() {
    const c = this.canvas, o = { signal: this.ac.signal };
    const pts = new Map();
    const at = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    let down = null, pinch = null, lastTap = 0;
    c.addEventListener('pointerdown', (e) => {
      if (e.button > 0 || !this.boxes) return;
      try { c.setPointerCapture(e.pointerId); } catch (_) { /* already gone */ }
      const p = at(e);
      pts.set(e.pointerId, p);
      this.setHover(null);
      if (pts.size > 1) { down = null; pinch = null; this.drag = null; return; }
      const reach = e.pointerType === 'mouse' ? 7 : 24;
      let near = -1, d = reach;
      this.cursors.forEach((k, i) => { const x = Math.abs(this.xPx(k.x) - p[0]); if (x < d) { d = x; near = i; } });
      down = { p, last: p, t: performance.now(), moved: false, near, box: this.paneAt(p[1]), off: near >= 0 ? this.xPx(this.cursors[near].x) - p[0] : 0 };
    }, o);
    c.addEventListener('pointermove', (e) => {
      const p = at(e);
      if (!pts.has(e.pointerId)) {
        if (e.pointerType === 'mouse' && this.boxes) {
          const inside = p[0] >= this.L && p[0] <= this.L + this.pw && p[1] < this.h - 20;
          const grab = this.cursors.some((k) => Math.abs(this.xPx(k.x) - p[0]) < 7);
          c.style.cursor = p[0] < this.L ? 'ns-resize' : grab ? 'ew-resize' : 'crosshair';
          this.setHover(inside ? this.xAt(p[0]) : null, p);
        }
        return;
      }
      pts.set(e.pointerId, p);
      if (pts.size === 1) {
        if (!down) return;
        if (!down.moved && Math.hypot(p[0] - down.p[0], p[1] - down.p[1]) < 6) return;
        if (!down.moved) {
          down.moved = true;
          // At full width there is nowhere to pan to, so a drag scrubs.
          if (down.p[0] < this.L) down.mode = 'y';
          else down.mode = down.near >= 0 || !this.zoomed() ? 'cursor' : 'pan';
          if (down.mode === 'cursor') { this.drag = true; if (down.near >= 0) this.active = down.near; }
        }
        const dx = p[0] - down.last[0], dy = p[1] - down.last[1];
        if (down.mode === 'cursor') this.setCursor(this.cursors.length ? this.active : 0, this.xAt(Math.max(this.L, Math.min(this.L + this.pw, p[0] + down.off))));
        else if (down.mode === 'y') { if (!this.yr[down.box.pane.id]) this.yr[down.box.pane.id] = [down.box.lo, down.box.hi]; this.panY(down.box, dy); } else { this.panX(dx); this.panY(down.box, dy); }
        down.last = p;
        return;
      }
      const [a, b] = [...pts.values()];
      const now = { dx: Math.abs(a[0] - b[0]), dy: Math.abs(a[1] - b[1]), x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 };
      if (pinch) {
        this.panX(now.x - pinch.x);
        if (pinch.useX && now.dx > 10) this.zoomX(now.x, now.dx / pinch.dx);
        if (pinch.useY && now.dy > 10) { const box = this.boxes.find((q) => q.pane.id === pinch.id); if (box) { this.zoomY(box, now.y, now.dy / pinch.dy); this.layoutNow(); } }
        Object.assign(pinch, { dx: Math.max(10, now.dx), dy: Math.max(10, now.dy), x: now.x, y: now.y });
      } else {
        // Which way the fingers are spread at the start says what to zoom.
        pinch = { ...now, useX: now.dx > now.dy * 0.5, useY: now.dy > now.dx, id: this.paneAt(now.y).pane.id };
        pinch.dx = Math.max(10, pinch.dx); pinch.dy = Math.max(10, pinch.dy);
      }
      this.onView();
    }, o);
    const up = (e) => {
      if (!pts.delete(e.pointerId)) return;
      const d = down;
      down = null; pinch = null;
      this.drag = null;
      if (e.type === 'pointerup' && d && !d.moved && performance.now() - d.t < 500) {
        const now = performance.now();
        if (now - lastTap < 320) { lastTap = 0; this.fit(); this.onView(); return; }
        lastTap = now;
        if (d.p[0] >= this.L) {
          if (d.near >= 0) { this.active = d.near; this.render(); this.onCursors(); } else this.setCursor(this.cursors.length ? this.active : 0, this.xAt(d.p[0]));
        }
        return;
      }
      this.render();
      this.onView();
    };
    c.addEventListener('pointerup', up, o);
    c.addEventListener('pointercancel', up, o);
    c.addEventListener('pointerleave', () => this.setHover(null), o);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (!this.boxes) return;
      const [x, y] = at(e), unit = e.deltaMode === 1 ? 16 : 1;
      if (!e.ctrlKey && Math.abs(e.deltaX) > Math.abs(e.deltaY)) { this.panX(-e.deltaX * unit); this.onView(); return; }
      const k = Math.exp(-(e.deltaY || e.deltaX) * unit * (e.ctrlKey ? 0.01 : 0.0016));
      if (x < this.L || e.shiftKey) this.zoomY(this.paneAt(y), y, k); else this.zoomX(Math.max(this.L, x), k);
      this.onView();
    }, { ...o, passive: false });
    c.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const mid = this.L + this.pw / 2;
      const dir = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (dir) this.stepCursor(dir * (e.shiftKey ? 10 : 1));
      else if (e.key === '+' || e.key === '=') this.zoomX(this.cursors.length ? this.xPx(this.cursors[this.active].x) : mid, 1.5);
      else if (e.key === '-') this.zoomX(mid, 1 / 1.5);
      else if (e.key === '0' || e.key === 'f') this.fit();
      else if ((e.key === 'Delete' || e.key === 'Backspace') && this.cursors.length) this.removeCursor(this.active);
      else return;
      e.preventDefault();
      this.onView();
    }, o);
  }
  layoutNow() { this.g.font = `${this.theme.px}px ${this.theme.font}`; this.layout(this.g); }
  stepCursor(k) {
    if (!this.cursors.length) { this.addCursor(); return; }
    const x = this.cursors[this.active].x;
    if (this.snap && this.sorted) {
      const [s, e] = this.runs[Math.max(0, this.run)];
      const v = valueAt(this.xs, this.xs, [s, e], x, true);
      if (v) { this.setCursor(this.active, this.xs[Math.max(s, Math.min(e - 1, v.i + k))]); this.reveal(this.cursors[this.active].x); return; }
    }
    this.setCursor(this.active, this.xAt(this.xPx(x) + k));
  }
  setHover(x, p) {
    if (x === null) { if (this.hover == null && this.tip.hidden) return; this.hover = null; this.tip.hidden = true; this.render(); return; }
    this.hover = this.snapX(this.clampX(x));
    this.render();
    if (this.tipFill) this.tipFill(this.tip, this.hover);
    this.tip.hidden = false;
    const w = this.tip.offsetWidth, h = this.tip.offsetHeight;
    this.tip.style.left = `${p[0] + 16 + w > this.w ? Math.max(0, p[0] - w - 16) : p[0] + 16}px`;
    this.tip.style.top = `${Math.max(4, Math.min(this.h - h - 4, p[1] - h / 2))}px`;
  }
  dispose() {
    this.dead = true;
    this.ac.abort(); this.ro.disconnect(); this.offTheme();
    if (this.raf) cancelAnimationFrame(this.raf);
    this.canvas.remove(); this.tip.remove();
  }
}
