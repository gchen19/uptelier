// Numbers for the plot viewer: axis ticks, engineering notation, fast min/max
// over long columns. No DOM.

const SI = [[1e15, 'P'], [1e12, 'T'], [1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p'], [1e-15, 'f'], [1e-18, 'a']];
// Units that never take a prefix: 3 mdB is not a thing anyone reads.
const PLAIN = new Set(['dB', '°', '', '%']);

export function siScale(v) {
  const a = Math.abs(v);
  if (!(a > 0) || !Number.isFinite(a)) return [1, ''];
  for (const s of SI) if (a >= s[0] * 0.9999999) return s;
  return SI[SI.length - 1];
}

// A number with `digits` significant figures and no trailing zeros' noise.
function sig(v, digits) {
  if (v === 0) return '0';
  const a = Math.abs(v);
  if (a >= 1e7 || a < 1e-4) return v.toExponential(Math.max(0, digits - 1)).replace('e+', 'e');
  const dec = Math.max(0, Math.min(8, digits - 1 - Math.floor(Math.log10(a))));
  return String(+v.toFixed(dec));
}
const minus = (s) => s.replace('-', '−');

// 2450000000, 'Hz' -> "2.45 GHz"
export function fmt(v, unit = '', digits = 4) {
  if (v === null || v === undefined || Number.isNaN(v)) return '–';
  if (!Number.isFinite(v)) return v > 0 ? '∞' : '−∞';
  // Decibels and degrees are read to a fixed place, not to so many digits.
  if ((unit === 'dB' || unit === '°') && Math.abs(v) < 1e4) return minus(String(+v.toFixed(unit === 'dB' ? 2 : 1) || 0)) + (unit === 'dB' ? ' dB' : unit);
  if (PLAIN.has(unit)) return minus(sig(v, digits)) + (unit === 'dB' ? ' dB' : unit);
  let [k, p] = siScale(v);
  // 999.99 m rounds to 1000 m: that is 1.
  if (Math.abs(+(v / k).toPrecision(digits)) >= 1000) { const i = SI.findIndex((x) => x[1] === p); if (i > 0) [k, p] = SI[i - 1]; }
  return `${minus(sig(v / k, digits))} ${p}${unit}`;
}
// Enough digits to tell x from its neighbours when zoomed far in.
export function fmtAt(v, unit, span) {
  const a = Math.abs(v), d = a > 0 && span > 0 ? Math.ceil(Math.log10(a / span)) + 4 : 5;
  return fmt(v, unit, Math.max(5, Math.min(12, d)));
}

// "2.4G", "2.4 GHz", "1e-3", "10us" -> a number, or NaN
export function parseSI(text, unit = '') {
  const m = /^\s*([-+−]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*([^\d\s]*)\s*$/i.exec(String(text).replace(',', '.'));
  if (!m) return NaN;
  const v = parseFloat(m[1].replace('−', '-'));
  let s = m[2];
  if (unit && s.toLowerCase().endsWith(unit.toLowerCase())) s = s.slice(0, s.length - unit.length);
  if (!s) return v;
  if (/^meg$/i.test(s)) return v * 1e6; // SPICE's own
  const c = s[0] === 'u' ? 'µ' : s[0] === 'K' ? 'k' : s[0] === 'g' ? 'G' : s[0] === 't' ? 'T' : s[0];
  // A lone M beside hertz means mega, whatever the phone's keyboard did.
  const hit = SI.find((x) => x[1] === (c === 'm' && unit === 'Hz' ? 'M' : c));
  return s.length === 1 && hit ? v * hit[0] : NaN;
}

// Round steps: 1, 2, 5 (or 45° steps for angles).
export function linTicks(lo, hi, want, unit = '') {
  const span = hi - lo;
  if (!(span > 0) || !Number.isFinite(span)) return { step: 1, ticks: [] };
  const raw = span / Math.max(1, want);
  let step;
  if (unit === '°' && raw > 5) step = [10, 15, 30, 45, 90, 180, 360, 720, 1440, 3600, 7200, 36000].find((s) => s >= raw) || raw;
  else {
    const p = 10 ** Math.floor(Math.log10(raw)), f = raw / p - 1e-9; // 2e-4 / 1e-4 is a hair over 2
    step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  }
  const ticks = [];
  for (let i = Math.ceil(lo / step - 1e-9); i * step <= hi + step * 1e-9 && ticks.length < 200; i++) ticks.push(i * step === 0 ? 0 : i * step);
  return { step, ticks };
}
// Labels for linear ticks share one prefix, so it can stand in the axis title.
export function linLabels({ step, ticks }, unit) {
  const top = ticks.reduce((m, t) => Math.max(m, Math.abs(t)), 0);
  const [k, p] = PLAIN.has(unit) ? [1, ''] : siScale(top || step);
  const s = step / k;
  const dec = Math.max(0, Math.min(10, -Math.floor(Math.log10(s) + 1e-9)));
  return { labels: ticks.map((t) => (Math.abs(t / k) >= 1e6 ? minus((t / k).toExponential(2)) : minus((t / k).toFixed(dec)))), prefix: p };
}
// Decades, with 2 and 5 (or finer lines) between them when there is room.
export function logTicks(lo, hi, px) {
  const a = Math.log10(lo), b = Math.log10(hi);
  const dec = b - a, per = px / Math.max(dec, 1e-9);
  const major = [], minor = [];
  if (dec < 1) { // inside a decade: ordinary round numbers read better
    const t = linTicks(lo, hi, Math.max(2, px / 80));
    return { major: t.ticks.filter((v) => v > 0), minor: [], step: t.step };
  }
  const every = Math.max(1, Math.ceil(44 / per));
  for (let e = Math.floor(a); e <= Math.ceil(b); e++) {
    const d = 10 ** e;
    for (let m = 1; m < 10; m++) {
      const v = m * d;
      if (v < lo * 0.999999 || v > hi * 1.000001) continue;
      if (m === 1 ? ((e % every) + every) % every === 0 : (m === 2 || m === 5) && per > 190) major.push(v);
      else if (per > 40 || m === 1) minor.push(v);
    }
  }
  return { major, minor };
}
export function logLabel(v, unit) {
  if (PLAIN.has(unit)) { const e = Math.log10(v); return v >= 1e-3 && v < 1e5 ? String(+v.toPrecision(3)) : `1e${Math.round(e)}`; }
  const [k, p] = siScale(v);
  return `${+(v / k).toPrecision(3)}${p}`;
}

// ---- dates (for tables with a time column) ----------------------------------
const MS = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 };
const TSTEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, MS.s, 2 * MS.s, 5 * MS.s, 10 * MS.s, 15 * MS.s, 30 * MS.s, MS.m, 2 * MS.m, 5 * MS.m, 10 * MS.m, 15 * MS.m, 30 * MS.m, MS.h, 2 * MS.h, 3 * MS.h, 6 * MS.h, 12 * MS.h, MS.d, 2 * MS.d, 7 * MS.d, 14 * MS.d, 30 * MS.d, 90 * MS.d, 365 * MS.d, 3650 * MS.d];
export function dateTicks(lo, hi, want) {
  const step = TSTEPS.find((s) => s >= (hi - lo) / Math.max(1, want)) || (hi - lo);
  const off = new Date(lo).getTimezoneOffset() * MS.m;
  const ticks = [];
  for (let t = Math.ceil((lo - off) / step) * step + off; t <= hi && ticks.length < 100; t += step) ticks.push(t);
  return { step, ticks };
}
const two = (n) => String(n).padStart(2, '0');
export function dateLabel(t, step) {
  const d = new Date(t);
  if (step >= 28 * MS.d) return `${d.getFullYear()}-${two(d.getMonth() + 1)}`;
  if (step >= MS.d) return `${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  if (step >= MS.m) return d.getHours() || d.getMinutes() ? `${two(d.getHours())}:${two(d.getMinutes())}` : `${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  if (step >= MS.s) return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  return `${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}
export function dateFull(t) {
  const d = new Date(t);
  const base = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  return d.getMilliseconds() ? `${base}.${String(d.getMilliseconds()).padStart(3, '0')}` : base;
}

// ---- searching and summarising columns ---------------------------------------

// First index in [s, e) whose x is not before v; x moves one way in the range.
export function lowerBound(xs, v, s, e) {
  const down = e - s > 1 && xs[e - 1] < xs[s];
  while (s < e) { const m = (s + e) >> 1; if (down ? xs[m] > v : xs[m] < v) s = m + 1; else e = m; }
  return s;
}
// y at x = v inside one run: on the line between two points, or (snap) at the
// nearest one. -> { x, y, i } or null when v is outside the run
export function valueAt(xs, ys, [s, e], v, snap = false) {
  if (e <= s) return null;
  const down = e - s > 1 && xs[e - 1] < xs[s];
  const lo = down ? xs[e - 1] : xs[s], hi = down ? xs[s] : xs[e - 1];
  const tol = (hi - lo) * 1e-9;
  if (v < lo - tol || v > hi + tol) return null;
  let i = Math.min(e - 1, lowerBound(xs, v, s, e));
  if (snap) {
    if (i > s && Math.abs(xs[i - 1] - v) <= Math.abs(xs[i] - v)) i--;
    return { x: xs[i], y: ys[i], i };
  }
  if (i === s || xs[i] === v) return { x: v, y: ys[i], i };
  const f = (v - xs[i - 1]) / (xs[i] - xs[i - 1]);
  return { x: v, y: ys[i - 1] + (ys[i] - ys[i - 1]) * f, i: f < 0.5 ? i - 1 : i };
}

// Min and max of any stretch of a long column without touching every sample:
// one summary per BLOCK samples, made once.
const BLOCK = 256;
export class MinMax {
  constructor(y) { this.y = y; this.lo = null; }
  _build() {
    const { y } = this, n = Math.ceil(y.length / BLOCK);
    this.lo = new Float64Array(n); this.hi = new Float64Array(n);
    for (let b = 0; b < n; b++) {
      let lo = Infinity, hi = -Infinity;
      for (let i = b * BLOCK, e = Math.min(y.length, i + BLOCK); i < e; i++) { const v = y[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
      this.lo[b] = lo; this.hi[b] = hi;
    }
  }
  // -> [min, max] over [s, e), [Infinity, -Infinity] when nothing is finite
  range(s, e) {
    const { y } = this;
    let lo = Infinity, hi = -Infinity;
    const scan = (a, b) => { for (let i = a; i < b; i++) { const v = y[i]; if (v < lo) lo = v; if (v > hi) hi = v; } };
    if (e - s < 4 * BLOCK) { scan(s, e); return [lo, hi]; }
    if (!this.lo) this._build();
    const a = Math.ceil(s / BLOCK), b = Math.floor(e / BLOCK);
    scan(s, a * BLOCK); scan(b * BLOCK, e);
    for (let k = a; k < b; k++) { if (this.lo[k] < lo) lo = this.lo[k]; if (this.hi[k] > hi) hi = this.hi[k]; }
    return [lo, hi];
  }
}

// Is x spread evenly in ratio rather than in difference? Then a log axis is
// what the sweep was made for.
export function wantsLog(xs, s = 0, e = xs.length) {
  const a = xs[s], b = xs[e - 1], m = xs[(s + e) >> 1];
  if (!(a > 0) || !(b > a) || b / a < 20 || e - s < 5) return false;
  return Math.abs(Math.log(m) - (Math.log(a) + Math.log(b)) / 2) < Math.log(b / a) * 0.15;
}
