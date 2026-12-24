// The waveform database: what a VCD or FST reader fills in and the viewer draws.
//
// A signal's changes are parallel arrays: `t` indexes the shared table of times,
// and the value lives next to it: one byte per change for a single bit, two
// bit-planes for a bus, doubles for a real, strings for text.
//   bit planes: val=0,xz=0 -> 0   val=1,xz=0 -> 1   val=1,xz=1 -> x   val=0,xz=1 -> z
// Pure code: runs in the worker, on the page and in tests.

export class Grow {
  constructor(T, n = 8) { this.a = new T(n); this.n = 0; }
  room(k) { if (this.n + k > this.a.length) { const b = new this.a.constructor(Math.max(this.n + k, this.a.length * 2)); b.set(this.a.subarray(0, this.n)); this.a = b; } }
  push(v) { if (this.n === this.a.length) this.room(1); this.a[this.n++] = v; }
  done() { return this.a.length === this.n ? this.a : this.a.slice(0, this.n); }
}

// kind: 'bit' | 'bus' | 'real' | 'text'
export class SignalBuilder {
  constructor(kind, width) {
    this.kind = kind; this.width = width; this.words = kind === 'bus' ? (width + 31) >> 5 : 0;
    this.t = new Grow(Uint32Array);
    this.v = kind === 'bit' ? new Grow(Uint8Array) : kind === 'real' ? new Grow(Float64Array) : kind === 'bus' ? new Grow(Uint32Array) : [];
    this.xz = null; // only once an x or z turns up
  }
  // Two changes at one time: the later one counts.
  _at(ti) {
    const n = this.t.n;
    if (n && this.t.a[n - 1] === ti) return n - 1;
    this.t.push(ti);
    return n;
  }
  bit(ti, code) { const i = this._at(ti); if (i === this.v.n) this.v.push(code); else this.v.a[i] = code; }
  real(ti, x) { const i = this._at(ti); if (i === this.v.n) this.v.push(x); else this.v.a[i] = x; }
  text(ti, s) { this.v[this._at(ti)] = s; }
  // A bus value; bits(k) -> 0,1,2 (x),3 (z) for bit k, 0 = least significant.
  bus(ti, bits) {
    const i = this._at(ti), w = this.words, at = i * w;
    if (at === this.v.n) { this.v.room(w); this.v.n += w; }
    for (let k = 0; k < w; k++) {
      let v = 0, z = 0;
      const top = Math.min(32, this.width - k * 32);
      for (let b = 0; b < top; b++) { const c = bits(k * 32 + b); if (c & 1) v |= 1 << b; if (c > 1) { z |= 1 << b; if (c === 2) v |= 1 << b; else v &= ~(1 << b); } }
      this.v.a[at + k] = v;
      this._z(at + k, z);
    }
  }
  // The same with whole words, for readers that have them (no x or z).
  words1(ti, get) {
    const i = this._at(ti), w = this.words, at = i * w;
    if (at === this.v.n) { this.v.room(w); this.v.n += w; }
    for (let k = 0; k < w; k++) { this.v.a[at + k] = get(k); if (this.xz) this._z(at + k, 0); }
  }
  _z(i, z) {
    if (!this.xz) { if (!z) return; this.xz = new Grow(Uint32Array, this.v.a.length); this.xz.n = i; }
    if (i >= this.xz.n) { this.xz.room(i + 1 - this.xz.n); this.xz.n = i + 1; }
    this.xz.a[i] = z;
  }
  done() {
    if (this.xz && this.xz.n < this.v.n) { this.xz.room(this.v.n - this.xz.n); this.xz.n = this.v.n; }
    return {
      kind: this.kind, width: this.width, words: this.words, n: this.t.n, t: this.t.done(),
      v: Array.isArray(this.v) ? this.v : this.v.done(), xz: this.xz ? this.xz.done() : null,
    };
  }
}

// The change in force at time x: the last with time <= x, or -1. times: the
// shared table.
export function changeAt(sig, times, x) {
  let lo = 0, hi = sig.n;
  while (lo < hi) { const m = (lo + hi) >> 1; if (times[sig.t[m]] <= x) lo = m + 1; else hi = m; }
  return lo - 1;
}

// ---- values as text -------------------------------------------------------

const bitAt = (s, i, b) => { const w = i * s.words + (b >> 5), m = 1 << (b & 31), v = (s.v[w] & m) !== 0, z = s.xz && (s.xz[w] & m) !== 0; return z ? (v ? 'x' : 'z') : v ? '1' : '0'; };
export function bits(s, i, max = Infinity) {
  if (s.kind === 'bit') return '01xz'[s.v[i]];
  let o = '';
  for (let b = Math.min(s.width, max) - 1; b >= 0; b--) o += bitAt(s, i, b);
  return o;
}
// -> 0 a clean number, 1 has x, 2 all z
export function unknown(s, i) {
  if (s.kind === 'bit') return s.v[i] === 2 ? 1 : s.v[i] === 3 ? 2 : 0;
  if (!s.xz) return 0;
  let any = 0, x = 0, all = true;
  for (let k = 0; k < s.words; k++) {
    const z = s.xz[i * s.words + k], full = (k === s.words - 1 && s.width & 31) ? (2 ** (s.width & 31)) - 1 : 0xffffffff;
    any |= z; x |= z & s.v[i * s.words + k];
    if (z !== full) all = false;
  }
  return !any ? 0 : all && !x ? 2 : 1;
}
export function toBig(s, i, signed) {
  if (s.kind === 'bit') return BigInt(s.v[i] & 1);
  let v = 0n;
  for (let k = s.words - 1; k >= 0; k--) v = (v << 32n) | BigInt(s.v[i * s.words + k]);
  if (signed && (s.v[i * s.words + ((s.width - 1) >> 5)] >>> ((s.width - 1) & 31)) & 1) v -= 1n << BigInt(s.width);
  return v;
}
// A double is enough for drawing.
export function toNumber(s, i, signed) {
  if (s.kind === 'real') return s.v[i];
  if (s.kind === 'text' || unknown(s, i)) return NaN;
  if (s.kind === 'bit') return s.v[i];
  let v = 0;
  for (let k = s.words - 1; k >= 0; k--) v = v * 4294967296 + s.v[i * s.words + k];
  if (signed && (s.v[i * s.words + ((s.width - 1) >> 5)] >>> ((s.width - 1) & 31)) & 1) v -= 2 ** s.width;
  return v;
}
export function fmtReal(v) {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  return a !== 0 && (a >= 1e6 || a < 1e-3) ? v.toExponential(4).replace(/\.?0+e/, 'e') : String(+v.toPrecision(6));
}
// radix: 'hex' | 'dec' | 'signed' | 'bin' | 'ascii'
// max: no more digits than this (the low ones), for vectors wider than any screen.
export function format(s, i, radix = 'hex', max = Infinity) {
  if (i < 0 || i >= s.n) return '';
  if (s.kind === 'text') return s.v[i];
  if (s.kind === 'real') return fmtReal(s.v[i]);
  if (s.kind === 'bit') return '01xz'[s.v[i]];
  const u = unknown(s, i);
  if (radix === 'bin') return bits(s, i, max);
  if (u === 2) return 'z';
  if (radix === 'hex' || u) {
    // A digit with unknown bits in it is an x (or z when all of it is).
    if (radix !== 'hex') return 'x';
    let o = '';
    for (let d = Math.min(Math.ceil(s.width / 4), max) - 1; d >= 0; d--) {
      const w = i * s.words + (d >> 3), sh = (d & 7) * 4, z = s.xz ? (s.xz[w] >>> sh) & 15 : 0, v = (s.v[w] >>> sh) & 15;
      const full = d === Math.ceil(s.width / 4) - 1 && s.width % 4 ? (1 << (s.width % 4)) - 1 : 15;
      o += !z ? v.toString(16) : z === full && !(v & z) ? 'z' : 'x';
    }
    return /^x+$/.test(o) ? 'x' : o;
  }
  if (radix === 'ascii') { let o = ''; for (let b = Math.ceil(s.width / 8) - 1; b >= 0; b--) { const c = (s.v[i * s.words + (b >> 2)] >>> ((b & 3) * 8)) & 255; o += c >= 32 && c < 127 ? String.fromCharCode(c) : c ? '·' : ''; } return `"${o}"`; }
  if (s.width <= 32) return String(toNumber(s, i, radix === 'signed'));
  return toBig(s, i, radix === 'signed').toString();
}

// ---- time -----------------------------------------------------------------

const UNITS = [[1, 's'], [1e-3, 'ms'], [1e-6, 'µs'], [1e-9, 'ns'], [1e-12, 'ps'], [1e-15, 'fs'], [1e-18, 'as']];
// Seconds with a unit that fits; step: how fine the digits have to be.
export function fmtTime(sec, step = 0) {
  if (sec === 0) return '0';
  const a = Math.abs(sec);
  let [k, u] = UNITS[UNITS.length - 1];
  for (const x of UNITS) if (a >= x[0] * 0.9999999) { [k, u] = x; break; }
  const v = sec / k;
  let d = step > 0 ? Math.max(0, Math.min(9, Math.ceil(-Math.log10(step / k) - 1e-6))) : Math.max(0, 6 - Math.ceil(Math.log10(Math.abs(v) + 1)));
  if (d > 15 - Math.ceil(Math.log10(Math.abs(v) + 1))) d = Math.max(0, 15 - Math.ceil(Math.log10(Math.abs(v) + 1)));
  let s = v.toFixed(d);
  if (s.includes('.')) s = s.replace(/\.?0+$/, '');
  return `${s} ${u}`;
}
export function fmtFreq(hz) {
  if (!Number.isFinite(hz) || hz <= 0) return '';
  for (const [k, u] of [[1e9, 'GHz'], [1e6, 'MHz'], [1e3, 'kHz']]) if (hz >= k * 0.99999995) return `${+(hz / k).toPrecision(5)} ${u}`;
  return `${+hz.toPrecision(5)} Hz`;
}
// "1ps", "100 fs", "10 us" -> seconds
export function parseTimescale(s) {
  const m = /(\d+)\s*(fs|ps|ns|us|ms|s|as)\b/i.exec(s || '');
  if (!m) return 0;
  return Number(m[1]) * { as: 1e-18, fs: 1e-15, ps: 1e-12, ns: 1e-9, us: 1e-6, ms: 1e-3, s: 1 }[m[2].toLowerCase()];
}

// ---- which signals to show first ------------------------------------------

// The signals someone opening the file most likely wants: the testbench's own
// (or the first scope that has any), clocks and resets on top, no parameters.
export function defaultSignals(scopes, vars, max = 14) {
  const kids = new Map();
  scopes.forEach((s, i) => { if (!kids.has(s.parent)) kids.set(s.parent, []); kids.get(s.parent).push(i); });
  const own = new Map();
  vars.forEach((v, i) => { if (v.type === 'parameter' || v.type === 'real_parameter') return; if (!own.has(v.scope)) own.set(v.scope, []); own.get(v.scope).push(i); });
  const rank = (n) => (/(^|_)(clk|clock)(_|\d|$)|^(clk|clock)/i.test(n) ? 0 : /(^|_)a?(rst|reset)n?(_|\d|$)|^a?(rst|reset)/i.test(n) ? 1 : 2);
  const out = [], seen = new Set();
  let queue = [-1];
  while (queue.length && out.length < Math.min(max, 6)) {
    const next = [];
    for (const s of queue) {
      const list = (own.get(s) || []).map((i, k) => ({ i, k, r: rank(vars[i].name) })).sort((a, b) => a.r - b.r || a.k - b.k);
      for (const { i } of list) { if (out.length >= max) break; if (seen.has(vars[i].id)) continue; seen.add(vars[i].id); out.push(i); }
      next.push(...(kids.get(s) || []));
    }
    queue = next;
  }
  return out;
}
