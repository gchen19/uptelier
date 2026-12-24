// Fast Signal Trace, GTKWave's compressed waveform format, written from the
// layout in libfst's fstapi.c (MIT, Tony Bybell). Everything is in sections: a
// header, the hierarchy, the widths, and blocks of value changes in which every
// signal's changes are compressed on their own. So only the signals on screen
// are ever unpacked.
import { SignalBuilder } from './wave-data.js';
import { inflateZlib, inflateGzip, lz4Block, fastLz } from './unpack.js';

const damaged = (why) => new Error(`The FST file is damaged (${why}).`);
const VTYPE = ['event', 'integer', 'parameter', 'real', 'real_parameter', 'reg', 'supply0', 'supply1', 'time', 'tri', 'triand', 'trior', 'trireg', 'tri0', 'tri1', 'wand', 'wire', 'wor', 'port', 'array', 'realtime', 'string', 'bit', 'logic', 'int', 'shortint', 'longint', 'byte', 'enum', 'shortreal'];
const STYPE = ['module', 'task', 'function', 'begin', 'fork', 'generate', 'struct', 'union', 'class', 'interface', 'package', 'program', 'architecture', 'procedure', 'function', 'record', 'process', 'block', 'generate', 'generate', 'generate', 'package'];
const MAX_UNPACKED = 1.5e9;

class Cur {
  constructor(b, p = 0, end = b.length) { this.b = b; this.p = p; this.end = end; }
  byte() { if (this.p >= this.end) throw damaged('it ends too early'); return this.b[this.p++]; }
  u64() { let v = 0; for (let i = 0; i < 8; i++) v = v * 256 + this.byte(); return v; }
  varint() { let v = 0, m = 1, c; do { c = this.byte(); v += (c & 127) * m; m *= 128; if (m > 2 ** 77) throw damaged('a number is too long'); } while (c & 128); return v; }
  svarint() { let v = 0, m = 1, c; do { c = this.byte(); v += (c & 127) * m; m *= 128; if (m > 2 ** 77) throw damaged('a number is too long'); } while (c & 128); return c & 64 ? v - m : v; }
  zstr() { const a = this.p; while (this.byte()) { /* to the 0 */ } let s = ''; for (let i = a; i < Math.min(this.p - 1, a + 2000); i++) s += String.fromCharCode(this.b[i]); try { return decodeURIComponent(escape(s)); } catch (_) { return s; } }
  take(n) { if (n < 0 || this.p + n > this.end) throw damaged('it ends too early'); const s = this.b.subarray(this.p, this.p + n); this.p += n; return s; }
}

export function isFst(b) {
  if (b[0] === 254 && b.length > 24) return b[17] === 0x1f && b[18] === 0x8b;
  return b[0] === 0 && b.length >= 330 && b[1] === 0 && b[7] * 256 + b[8] === 329;
}

export function parseFst(b) {
  if (b[0] === 254) { const c = new Cur(b, 1); if (!c.u64()) throw new Error('This FST file was never finished: the simulator is still running or stopped early.'); const n = c.u64(); b = inflateGzip(b.subarray(17), n); }
  if (!isFst(b)) throw new Error('This is not an FST file.');
  const h = new Cur(b, 9);
  let start = h.u64(), end = h.u64();
  const live = start === 0 && end === 0; // the header is filled in when the file is closed
  const e = h.take(8), little = new DataView(e.buffer, e.byteOffset, 8).getFloat64(0, true) === Math.E;
  h.u64();
  const nScopes = h.u64(), nVars = h.u64();
  let handles = h.u64();
  h.u64();
  const scale = (h.byte() << 24) >> 24;
  const text = (n) => { const s = h.take(n); let o = ''; for (const c of s) { if (!c) break; o += String.fromCharCode(c); } return o.trim(); };
  const info = { version: text(128), date: text(128) };
  h.byte();
  const notes = [], blocks = [];
  let geom = null, hier = null, blackouts = 0;
  for (let p = 0; p + 9 <= b.length;) {
    const type = b[p], c = new Cur(b, p + 1), len = c.u64();
    if (type === 255 || !len || p + 1 + len > b.length) { notes.push('The end of the file is missing: the simulator may still be running.'); break; }
    if (type === 1 || type === 5 || type === 8) blocks.push({ type, at: p + 1, len, beg: c.u64(), end: c.u64() });
    else if (type === 3) geom = { un: c.u64(), n: c.u64(), data: c.take(len - 24) };
    else if (type === 4 || type === 6 || type === 7) hier = { type, un: c.u64(), data: c.take(len - 16) };
    else if (type === 2) blackouts = c.varint();
    p += 1 + len;
  }
  if (blackouts) notes.push('The dump was switched off for part of the time.');
  if (!hier) throw new Error(live || notes.length ? 'This FST file is cut off or not finished: the simulator has to close it before it can be read.' : 'This FST file has no list of signals in it.');
  if (live && blocks.length) { start = blocks[0].beg; end = blocks[blocks.length - 1].end; }

  // ---- hierarchy ----
  let hb;
  if (hier.un > MAX_UNPACKED) throw damaged('hierarchy size');
  if (hier.type === 4) hb = inflateGzip(hier.data, hier.un);
  else if (hier.type === 6) hb = lz4Block(hier.data, hier.un);
  else { const c = new Cur(hier.data), n = c.varint(); hb = lz4Block(lz4Block(hier.data.subarray(c.p), n), hier.un); }
  const scopes = [], vars = [], lens = [], reals = [];
  let scope = -1, next = 0;
  for (const c = new Cur(hb); c.p < c.end;) {
    const tag = c.byte();
    if (tag === 254) { const t = c.byte(), name = c.zstr(); c.zstr(); scopes.push({ name, type: STYPE[t] || 'scope', parent: scope }); scope = scopes.length - 1; } else if (tag === 255) { if (scope >= 0) scope = scopes[scope].parent; } else if (tag === 252) { c.take(2); c.zstr(); c.varint(); } else if (tag === 253) { /* end of an attribute */ } else if (tag < VTYPE.length) {
      c.byte(); // direction
      let name = c.zstr(), len = c.varint();
      const alias = c.varint(), id = alias ? alias - 1 : next++;
      if (tag === 18) len = Math.floor((len - 2) / 3);
      const real = tag === 3 || tag === 4 || tag === 20 || tag === 29;
      if (!alias) { lens[id] = len; reals[id] = real; }
      const m = /^(.*?)\s*(\[-?\d+(?::-?\d+)?\])$/.exec(name);
      let range = '';
      if (m && m[1]) { name = m[1]; range = m[2]; }
      vars.push({ name: name.replace(/^\\/, ''), range, type: VTYPE[tag], width: Math.max(1, len), scope, id, kind: '' });
    } else throw damaged('hierarchy');
  }
  if (!vars.length) throw new Error('This FST file declares no signals.');
  // The widths as the value blocks use them.
  if (geom) {
    const raw = geom.data.length === geom.un ? geom.data : inflateZlib(geom.data, geom.un), c = new Cur(raw);
    handles = geom.n;
    for (let i = 0; i < handles && c.p < c.end; i++) { const v = c.varint(); reals[i] = v === 0; lens[i] = v === 0 ? 8 : v === 0xffffffff ? 0 : v; }
  } else handles = Math.max(handles, next);
  const kindOf = (i) => (reals[i] ? 'real' : lens[i] === 0 ? 'text' : lens[i] === 1 ? 'bit' : 'bus');
  for (const v of vars) { v.kind = kindOf(v.id); if (v.kind === 'real') v.width = 64; else if (lens[v.id]) v.width = lens[v.id]; }
  if (vars.length < nVars || scopes.length < nScopes) notes.push('Part of the signal list is missing.');

  // ---- times: one table for the whole file, block after block ----
  let nt = 0;
  for (const k of blocks) {
    const c = new Cur(b, k.at + k.len - 24);
    k.tun = c.u64(); k.tcl = c.u64(); k.tn = c.u64();
    if (k.tcl > k.len || k.tun > MAX_UNPACKED || k.tn > k.tun) throw damaged('time table');
    nt += k.tn;
  }
  let times = new Float64Array(nt + 1);
  nt = 0;
  for (const k of blocks) {
    const raw = b.subarray(k.at + k.len - 24 - k.tcl, k.at + k.len - 24), c = new Cur(k.tun === k.tcl ? raw : inflateZlib(raw, k.tun));
    let t = 0;
    // The first block may start before its first change: its opening values
    // (the "frame") then need a time of their own.
    if (k === blocks[0]) { const f = new Cur(c.b).varint(); k.framed = f !== k.beg; if (k.framed) times[nt++] = k.beg; }
    k.t0 = nt;
    for (let i = 0; i < k.tn; i++) { t += c.varint(); times[nt++] = t; }
  }
  if (!nt) { nt = 1; times[0] = start; notes.push('The file has signals but no recorded values.'); }
  times = times.subarray(0, nt);

  // Where each signal's changes are in a block.
  const chains = (k) => {
    if (k.chain) return k.chain;
    const c = new Cur(b, k.at + 32), fun = c.varint(), fcl = c.varint(), fn = c.varint();
    k.frame = { un: fun, n: fn, data: c.take(fcl) };
    const max = c.varint();
    if (max > 2 ** 26) throw damaged('signal count');
    k.vc = c.p; k.pack = c.byte();
    const ip = k.at + k.len - 24 - k.tcl - 8, clen = new Cur(b, ip).u64(), ix = new Cur(b, ip - clen, ip);
    if (clen > k.len) throw damaged('index');
    const at = new Float64Array(max + 1), len = new Int32Array(max + 1);
    let i = 0, pv = 0, last = -1, alias = 0;
    const real = () => { if (last >= 0) len[last] = pv - at[last]; last = i; at[i++] = pv; };
    while (ix.p < ix.end) {
      if (i > max) throw damaged('index');
      if (k.type === 8) {
        if (b[ix.p] & 1) {
          const v = Math.floor(ix.svarint() / 2);
          if (v > 0) { pv += v; real(); } else { if (v < 0) alias = v; len[i++] = alias; }
        } else i += Math.floor(ix.varint() / 2);
      } else {
        const v = ix.varint();
        if (!v) len[i++] = -ix.varint(); else if (v % 2) { pv += (v - 1) / 2; real(); } else i += v / 2;
      }
    }
    if (last >= 0) len[last] = ip - clen - k.vc - at[last];
    for (let j = 0; j < i; j++) if (len[j] < 0 && !at[j]) { const o = -len[j] - 1; if (o < j) { at[j] = at[o]; len[j] = len[o]; } else len[j] = 0; }
    k.chain = { at, len, n: Math.min(i, max) };
    return k.chain;
  };
  const unpack = (k, i) => {
    const ch = chains(k);
    if (i >= ch.n || !ch.at[i]) return null;
    const c = new Cur(b, k.vc + ch.at[i], k.vc + ch.at[i] + ch.len[i]), p0 = c.p, un = c.varint();
    if (!un) return c.take(ch.len[i] - (c.p - p0));
    // The length of the chain counts from its first byte, the size included.
    const src = c.take(ch.len[i] - (c.p - p0));
    if (un > MAX_UNPACKED) throw damaged('block size');
    return k.pack === 52 ? lz4Block(src, un) : k.pack === 70 ? fastLz(src, un) : inflateZlib(src, un);
  };
  let frame0 = null;
  const f64 = new DataView(new ArrayBuffer(8));
  const readReal = (d, p) => { for (let j = 0; j < 8; j++) f64.setUint8(j, d[p + j]); return f64.getFloat64(0, little); };
  const CODES = { 48: 0, 49: 1, 120: 2, 88: 2, 122: 3, 90: 3, 104: 1, 72: 1, 117: 2, 85: 2, 119: 2, 87: 2, 108: 0, 76: 0, 45: 2, 63: 2 };
  const one = [2, 3, 1, 2, 2, 0, 2, 2]; // "xzhuwl-?"
  const code = (ch) => { const v = CODES[ch]; return v === undefined ? 2 : v; };

  function signal(i) {
    const kind = kindOf(i), len = lens[i], s = new SignalBuilder(kind, kind === 'real' ? 64 : Math.max(1, len));
    // Opening values.
    if (blocks.length && blocks[0].framed && len) {
      const k = blocks[0];
      if (!frame0) {
        chains(k);
        const f = k.frame.un === k.frame.data.length ? k.frame.data : inflateZlib(k.frame.data, k.frame.un), off = new Float64Array(k.frame.n + 1);
        for (let j = 0; j < k.frame.n; j++) off[j + 1] = off[j] + (lens[j] || 0);
        frame0 = { f, off, n: k.frame.n };
      }
      if (i < frame0.n && frame0.off[i + 1] <= frame0.f.length) {
        const p = frame0.off[i], f = frame0.f;
        if (kind === 'real') s.real(0, readReal(f, p)); else if (kind === 'bit') s.bit(0, code(f[p])); else s.bus(0, (n) => code(f[p + len - 1 - n]));
      }
    }
    for (const k of blocks) {
      const d = unpack(k, i);
      if (!d) continue;
      const c = new Cur(d);
      let ti = k.t0;
      const max = k.t0 + k.tn;
      while (c.p < c.end) {
        const v = c.varint();
        if (kind === 'bit') {
          if (v & 1) { ti += Math.floor(v / 16); if (ti >= max) throw damaged('time index'); s.bit(ti, one[(v >> 1) & 7]); } else { ti += Math.floor(v / 4); if (ti >= max) throw damaged('time index'); s.bit(ti, (v >> 1) & 1); }
          continue;
        }
        ti += Math.floor(v / 2);
        if (ti >= max) throw damaged('time index');
        if (kind === 'text') { const n = c.varint(), t = c.take(n); let o = ''; for (let j = 0; j < Math.min(n, 400); j++) o += String.fromCharCode(t[j]); s.text(ti, o); } else if (kind === 'real') { if (v & 1) s.real(ti, readReal(c.take(8), 0)); else { const q = c.take(1)[0], r = new Uint8Array(8); for (let j = 0; j < 8; j++) r[j] = (q >> (7 - j)) & 1 ? 49 : 48; s.real(ti, readReal(r, 0)); } } else if (v & 1) { const t = c.take(len); s.bus(ti, (n) => code(t[len - 1 - n])); } else {
          // Packed bits, most significant first, padded at the end.
          const n = (len + 7) >> 3, t = c.take(n), pad = n * 8 - len;
          s.words1(ti, (w) => {
            let o = 0;
            for (let q = 3; q >= 0; q--) o = (o << 8) | byteAt(t, n, pad, w * 4 + q);
            return o >>> 0;
          });
        }
      }
    }
    return s.done();
  }
  // Byte q (0 = least significant) of a value stored left-aligned.
  function byteAt(t, n, pad, q) {
    const j = n - 1 - q;
    if (j < 0) return 0;
    return ((t[j] >> pad) | (j > 0 ? t[j - 1] << (8 - pad) : 0)) & 255;
  }

  return {
    format: 'FST', sec: 10 ** scale, scopes, vars, notes, info, cut: false, changes: 0,
    times, start: Math.min(start, times[0]), end: Math.max(end, times[nt - 1]),
    signals: (ids) => ids.map(signal), count: Math.max(handles, next),
  };
}
