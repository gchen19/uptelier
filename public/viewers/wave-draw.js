// Drawing one row of a waveform. The work is bounded by the width in pixels,
// not by the number of changes: where changes are closer than a pixel or two,
// the drawing jumps ahead by binary search and paints a solid block.
import { changeAt, format, unknown, toNumber } from './wave-data.js';

// v: { t0, spp, x0, x1 } left time, time per pixel, pixel range of the traces
export const timeAt = (v, x) => v.t0 + (x - v.x0) * v.spp;
export const xAt = (v, t) => v.x0 + (t - v.t0) / v.spp;
const DENSE = 2; // px

// Walk the visible part of a signal: seg(xa, xb, i) for one steady value,
// dense(xa, xb) for a stretch with too many changes to tell apart.
export function runs(sig, times, v, end, seg, dense) {
  const last = Math.min(v.x1, xAt(v, end));
  let i = changeAt(sig, times, v.t0), x = i < 0 ? v.x0 : Math.max(v.x0 - 8, xAt(v, times[sig.t[i]]));
  if (i < 0) { if (!sig.n) return; i = 0; x = xAt(v, times[sig.t[0]]); }
  let from = -1;
  while (x < last && i < sig.n) {
    const next = i + 1 < sig.n ? Math.min(last, xAt(v, times[sig.t[i + 1]])) : last;
    if (next - x >= DENSE || i + 1 >= sig.n) {
      if (from >= 0) { dense(from, x); from = -1; }
      seg(x, next, i);
      x = next; i++;
      continue;
    }
    if (from < 0) from = x;
    const to = x + DENSE, j = changeAt(sig, times, timeAt(v, to));
    i = Math.max(i + 1, j);
    x = Math.max(xAt(v, times[sig.t[i]]), x + 0.01);
    if (x < to) x = to;
  }
  if (from >= 0) dense(from, Math.min(x, last));
}

export function drawBit(g, sig, times, v, end, y0, y1, c) {
  const hi = y0 + 1, lo = y1 - 1, mid = (y0 + y1) / 2;
  const line = [], fill = [], xs = [], zs = [], blocks = [];
  let py = null;
  runs(sig, times, v, end, (a, b, i) => {
    const k = sig.v[i];
    if (k === 2) xs.push([a, b]); else if (k === 3) zs.push([a, b]); else { const y = k ? hi : lo; line.push([a, py === null ? y : py, y, b]); if (k) fill.push([a, b]); py = y; return; }
    py = k === 3 ? mid : null;
  }, (a, b) => { blocks.push([a, b]); py = null; });
  g.fillStyle = c.bit; g.globalAlpha = 0.13;
  for (const [a, b] of fill) g.fillRect(a, hi, b - a, lo - hi);
  g.globalAlpha = 0.55;
  for (const [a, b] of blocks) g.fillRect(a, hi, Math.max(1, b - a), lo - hi);
  g.globalAlpha = 1;
  g.strokeStyle = c.bit; g.lineWidth = 1.5; g.beginPath();
  for (const [a, p, y, b] of line) { if (p !== y) { g.moveTo(a, p); g.lineTo(a, y); } else g.moveTo(a, y); g.lineTo(b, y); }
  g.stroke();
  hatch(g, xs, hi, lo, c.bad);
  if (zs.length) { g.strokeStyle = c.z; g.beginPath(); for (const [a, b] of zs) { g.moveTo(a, mid); g.lineTo(b, mid); } g.stroke(); }
}
// Unknown: a hatched box, so it is told apart without colour.
function hatch(g, list, y0, y1, color) {
  if (!list.length) return;
  g.fillStyle = color; g.strokeStyle = color; g.lineWidth = 1;
  for (const [a, b] of list) {
    g.globalAlpha = 0.16; g.fillRect(a, y0, Math.max(1, b - a), y1 - y0); g.globalAlpha = 1;
    if (b - a < 4) { g.fillRect(a, y0, Math.max(1, b - a), y1 - y0); continue; }
    g.save(); g.beginPath(); g.rect(a, y0, b - a, y1 - y0); g.clip();
    g.globalAlpha = 0.55; g.beginPath();
    const h = y1 - y0, from = Math.max(a, -20) - h;
    for (let x = from - (from % 7); x < Math.min(b, 6000); x += 7) { g.moveTo(x, y1); g.lineTo(x + h, y0); }
    g.stroke(); g.restore(); g.globalAlpha = 1;
    g.strokeRect(a + 0.5, y0 + 0.5, Math.max(1, b - a - 1), h - 1);
  }
}

export function drawBus(g, sig, times, v, end, y0, y1, c, radix, font) {
  const hi = y0 + 1, lo = y1 - 1, mid = (y0 + y1) / 2, segs = [], blocks = [];
  runs(sig, times, v, end, (a, b, i) => segs.push([a, b, i]), (a, b) => blocks.push([a, b]));
  g.fillStyle = c.bus; g.globalAlpha = 0.5;
  for (const [a, b] of blocks) g.fillRect(a, hi, Math.max(1, b - a), lo - hi);
  g.globalAlpha = 1;
  const kinds = [[], [], []];
  for (const s of segs) kinds[sig.kind === 'text' ? 0 : unknown(sig, s[2])].push(s);
  const shape = (list, color) => {
    if (!list.length) return;
    g.beginPath();
    for (const [a, b] of list) {
      const k = Math.min(4, (b - a) / 2);
      g.moveTo(a, mid); g.lineTo(a + k, hi); g.lineTo(b - k, hi); g.lineTo(b, mid); g.lineTo(b - k, lo); g.lineTo(a + k, lo); g.closePath();
    }
    g.fillStyle = color; g.globalAlpha = 0.12; g.fill(); g.globalAlpha = 1;
    g.strokeStyle = color; g.lineWidth = 1.25; g.stroke();
  };
  shape(kinds[0], c.bus);
  shape(kinds[1], c.bad);
  if (kinds[2].length) { g.strokeStyle = c.z; g.lineWidth = 1.5; g.beginPath(); for (const [a, b] of kinds[2]) { g.moveTo(a, mid); g.lineTo(b, mid); } g.stroke(); }
  g.font = font; g.textBaseline = 'middle';
  const cw = g.measureText('0').width;
  let prev = -1;
  for (const [a, b, i] of segs) {
    const xa = Math.max(a, v.x0) + 6, xb = Math.min(b, v.x1) - 6, room = Math.floor((xb - xa) / cw);
    if (room < 1) continue;
    const u = sig.kind === 'text' ? 0 : unknown(sig, i);
    if (u === 2) continue;
    let s = format(sig, i, radix, room + 1);
    if (s.length > room) { if (room < 3) continue; s = radix === 'hex' || radix === 'bin' ? '…' + s.slice(-(room - 1)) : s.slice(0, room - 1) + '…'; }
    g.fillStyle = u ? c.bad : c.ink;
    const w = s.length * cw, x = xa + (xb - xa - w) / 2;
    if (x > prev) { g.fillText(s, x, mid + 0.5); prev = x + w; }
  }
  g.textBaseline = 'alphabetic';
}

// Extremes of a signal, and of blocks of 256 changes so a million of them can
// be drawn as an envelope.
const BLOCK = 256;
export function extent(sig, signed) {
  const key = signed ? 'extS' : 'extU';
  if (sig[key]) return sig[key];
  const n = Math.ceil(sig.n / BLOCK), lo = new Float64Array(n), hi = new Float64Array(n);
  let min = Infinity, max = -Infinity;
  for (let b = 0; b < n; b++) {
    let l = Infinity, h = -Infinity;
    for (let i = b * BLOCK, z = Math.min(sig.n, i + BLOCK); i < z; i++) { const x = toNumber(sig, i, signed); if (Number.isFinite(x)) { if (x < l) l = x; if (x > h) h = x; } }
    lo[b] = l; hi[b] = h;
    if (l < min) min = l; if (h > max) max = h;
  }
  return (sig[key] = { min, max, lo, hi });
}
function range(sig, e, signed, a, b) { // extremes of changes a..b
  let l = Infinity, h = -Infinity;
  while (a <= b) {
    if (a % BLOCK === 0 && a + BLOCK - 1 <= b) { const k = a / BLOCK; if (e.lo[k] < l) l = e.lo[k]; if (e.hi[k] > h) h = e.hi[k]; a += BLOCK; continue; }
    const x = toNumber(sig, a, signed);
    if (Number.isFinite(x)) { if (x < l) l = x; if (x > h) h = x; }
    a++;
  }
  return [l, h];
}
export function drawAnalog(g, sig, times, v, end, y0, y1, c, signed) {
  const e = extent(sig, signed);
  if (!(e.max >= e.min)) return;
  const pad = 3, k = (y1 - y0 - 2 * pad) / (e.max - e.min || 1), Y = (x) => (e.max === e.min ? (y0 + y1) / 2 : y1 - pad - (x - e.min) * k);
  if (e.min < 0 && e.max > 0) { g.strokeStyle = c.grid; g.lineWidth = 1; g.beginPath(); g.moveTo(v.x0, Y(0)); g.lineTo(Math.min(v.x1, xAt(v, end)), Y(0)); g.stroke(); }
  const last = Math.min(v.x1, xAt(v, end));
  g.strokeStyle = c.real; g.lineWidth = 1.5; g.lineJoin = 'round'; g.beginPath();
  let i = changeAt(sig, times, v.t0), x = i < 0 ? v.x0 : Math.max(v.x0 - 8, xAt(v, times[sig.t[i]])), pen = false;
  if (i < 0) { if (!sig.n) return; i = 0; x = xAt(v, times[sig.t[0]]); }
  const bad = [];
  while (x < last && i < sig.n) {
    const next = i + 1 < sig.n ? Math.min(last, xAt(v, times[sig.t[i + 1]])) : last;
    if (next - x >= 1 || i + 1 >= sig.n) {
      const val = toNumber(sig, i, signed);
      if (Number.isFinite(val)) { const y = Y(val); if (pen) g.lineTo(x, y); else g.moveTo(x, y); g.lineTo(next, y); pen = true; } else { bad.push([x, next]); pen = false; }
      x = next; i++;
      continue;
    }
    const j = Math.max(i + 1, changeAt(sig, times, timeAt(v, x + 1))), [l, h] = range(sig, e, signed, i, j);
    if (h >= l) { if (pen) g.lineTo(x, Y(h)); else g.moveTo(x, Y(h)); g.lineTo(x, Y(l)); pen = true; }
    i = j; x = Math.max(x + 1, xAt(v, times[sig.t[i]]));
  }
  g.stroke();
  hatch(g, bad, y0 + 1, y1 - 1, c.bad);
}

// Round times for the axis: steps of 1, 2, 5 times a power of ten, in seconds.
const UNITS = [[1, 's'], [1e-3, 'ms'], [1e-6, 'µs'], [1e-9, 'ns'], [1e-12, 'ps'], [1e-15, 'fs']];
export function ticks(v, sec, minPx = 84) {
  const want = v.spp * sec * minPx;
  let step = 10 ** Math.floor(Math.log10(want));
  for (const k of [1, 2, 5, 10]) if (step * k >= want * 0.999999) { step *= k; break; }
  // A step can't be finer than the simulator's own resolution.
  if (step < sec) step = sec;
  const a = v.t0 * sec, b = timeAt(v, v.x1) * sec, big = Math.max(Math.abs(a), Math.abs(b), step);
  // One unit for the whole axis: the biggest in which the step stays short.
  let u = UNITS[UNITS.length - 1];
  for (const q of UNITS) if (big >= q[0] * 0.999 && step / q[0] >= 0.00099) { u = q; break; }
  const digits = Math.max(0, Math.min(6, Math.ceil(-Math.log10(step / u[0]) - 1e-6))), out = [];
  // Nothing happens before 0, so no times are written there.
  const n0 = Math.max(0, Math.ceil(a / step - 1e-6));
  for (let n = n0; n * step <= b && out.length < 200; n++) out.push({ x: xAt(v, n * step / sec), label: `${(n * step / u[0]).toFixed(digits)} ${u[1]}` });
  return { list: out, minor: step / 5 / sec };
}
