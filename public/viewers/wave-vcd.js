// Value Change Dump (IEEE 1364, plus GTKWave's string values). Read in one pass
// over the bytes: a dump is easily a hundred megabytes of three-character lines.
import { SignalBuilder, parseTimescale } from './wave-data.js';

// Enough for a 100 MB dump; past it the file is cut and the viewer says so.
export const MAX_CHANGES = 30e6;

export function isVcd(b) {
  let i = 0;
  while (i < b.length && b[i] <= 32) i++;
  return b[i] === 36; // '$'
}

const CODE = new Uint8Array(256).fill(255);
for (const [c, v] of [['0', 0], ['1', 1], ['x', 2], ['X', 2], ['z', 3], ['Z', 3], ['u', 2], ['U', 2], ['w', 2], ['W', 2], ['-', 2], ['h', 1], ['H', 1], ['l', 0], ['L', 0]]) CODE[c.charCodeAt(0)] = v;

export function parseVcd(b, progress = () => {}, limit = MAX_CHANGES) {
  if (!isVcd(b)) throw new Error('This is not a VCD file.');
  const end = b.length;
  let p = 0;
  const str = (a, z) => { let s = ''; for (let i = a; i < z; i++) s += String.fromCharCode(b[i]); return s; };
  const word = () => { while (p < end && b[p] <= 32) p++; const a = p; while (p < end && b[p] > 32) p++; return a < p ? str(a, p) : null; };
  const body = () => { const o = []; for (let w = word(); w !== null && w !== '$end'; w = word()) o.push(w); return o; };

  const scopes = [], vars = [], builders = [], notes = [];
  const info = { date: '', version: '' };
  // Identifier codes are short strings of printable characters; read as a number
  // in base 95 they index an array, with a map for the unusual long ones.
  const direct = new Int32Array(95 * 96 * 96).fill(-1), far = new Map();
  const slot = (a, z) => {
    if (z - a <= 3) { let k = 0; for (let i = a; i < z; i++) k = k * 95 + (b[i] - 32); if (k >= 0 && k < direct.length) return k; }
    return -1;
  };
  const find = (a, z) => { const k = slot(a, z); if (k >= 0) return direct[k]; const v = far.get(str(a, z)); return v === undefined ? -1 : v; };

  let scope = -1, sec = 1e-9, header = true, known = false;
  while (header) {
    const w = word();
    if (w === null) break;
    switch (w) {
      case '$scope': { const t = body(); scopes.push({ name: t.slice(1).join(' ') || t[0] || '', type: t[0] || '', parent: scope }); scope = scopes.length - 1; break; }
      case '$upscope': body(); if (scope >= 0) scope = scopes[scope].parent; break;
      case '$timescale': { const s = parseTimescale(body().join(' ')); if (s) { sec = s; known = true; } break; }
      case '$date': info.date = body().join(' '); break;
      case '$version': info.version = body().join(' '); break;
      case '$var': {
        const t = body();
        if (t.length < 4) break;
        const [type, w1, code, ...rest] = t;
        const width = Math.max(1, Math.min(65536, parseInt(w1, 10) || 1));
        const kind = type === 'real' || type === 'realtime' || type === 'real_parameter' || type === 'shortreal' ? 'real' : type === 'string' ? 'text' : width === 1 ? 'bit' : 'bus';
        const bytes = code.split('').map((c) => c.charCodeAt(0));
        let k = 0;
        for (const c of bytes) k = k * 95 + (c - 32);
        const short = bytes.length <= 3 && k >= 0 && k < direct.length;
        let id = short ? direct[k] : far.has(code) ? far.get(code) : -1;
        if (id < 0) { id = builders.length; builders.push(new SignalBuilder(kind, width)); if (short) direct[k] = id; else far.set(code, id); }
        let name = rest.join(' ');
        // "data [7:0]" and "data[7:0]" are the same thing.
        const m = /^(.*?)\s*(\[-?\d+(?::-?\d+)?\])$/.exec(name);
        let range = '';
        if (m && m[1]) { name = m[1]; range = m[2]; }
        vars.push({ name: name.replace(/^\\/, ''), range, type, kind: builders[id].kind, width: builders[id].width, scope, id });
        break;
      }
      case '$enddefinitions': body(); header = false; break;
      default: if (w[0] === '$') body(); else throw new Error('The VCD file is damaged: it has no end of its definitions.');
    }
  }
  if (!vars.length) throw new Error('This VCD file declares no signals.');
  if (!known) notes.push('The file gives no time unit; 1 ns is assumed.');

  let times = new Float64Array(1024), nt = 0, changes = 0, now = -1, cut = false, tick = 0, bad = 0;
  const setTime = (t) => {
    if (nt && t <= times[nt - 1]) { now = nt - 1; return; } // repeated, or going back: keep order
    if (nt === times.length) { const a = new Float64Array(nt * 2); a.set(times); times = a; }
    times[nt] = t; now = nt++;
  };
  while (p < end) {
    const c = b[p];
    if (c <= 32) { p++; continue; }
    if ((++tick & 0xfffff) === 0) progress(p / end);
    if (c === 35) { // '#': a time
      let t = 0, q = p + 1;
      for (; q < end && b[q] >= 48 && b[q] <= 57; q++) t = t * 10 + (b[q] - 48);
      p = q;
      while (p < end && b[p] > 32) p++; // a fraction, if someone wrote one
      // Times take memory too, even with nothing happening at them.
      if (changes + 2 * nt > limit) { cut = true; break; }
      setTime(t);
      continue;
    }
    if (c === 36) { // '$': dumpvars, end, comment, …
      const w = word();
      if (w === '$comment') body();
      continue;
    }
    if (now < 0) setTime(0);
    if (CODE[c] !== 255) {
      const a = ++p;
      while (p < end && b[p] > 32) p++;
      const id = find(a, p);
      if (id < 0) { bad++; continue; }
      const s = builders[id];
      if (s.kind === 'bit') s.bit(now, CODE[c]); else if (s.kind === 'bus') s.bus(now, (k) => (k ? (CODE[c] === 1 ? 0 : CODE[c]) : CODE[c]));
      changes++;
      continue;
    }
    // b1010 id, r1.5 id, sTEXT id
    const a = p + 1;
    while (p < end && b[p] > 32) p++;
    const z = p;
    while (p < end && b[p] <= 32) p++;
    const i0 = p;
    while (p < end && b[p] > 32) p++;
    if (i0 === p) break;
    const id = find(i0, p);
    if (id < 0) { bad++; continue; }
    const s = builders[id];
    if (c === 98 || c === 66) {
      const n = z - a;
      if (s.kind === 'bus') {
        // Short values are extended: with x or z when that is the top digit, else 0.
        const top = n ? CODE[b[a]] : 0, ext = top === 2 || top === 3 ? top : 0;
        s.bus(now, (k) => { if (k >= n) return ext; const v = CODE[b[z - 1 - k]]; return v === 255 ? 2 : v; });
        changes += s.words;
      } else if (s.kind === 'bit') { const v = n ? CODE[b[z - 1]] : 2; s.bit(now, v === 255 ? 2 : v); changes++; }
    } else if (c === 114 || c === 82) {
      const r = str(a, z), v = /^[-+]?inf/i.test(r) ? (r[0] === '-' ? -Infinity : Infinity) : Number(r);
      if (s.kind === 'real') { s.real(now, v); changes += 2; }
    } else if (c === 115 || c === 83) {
      const v = str(a, Math.min(z, a + 400));
      if (s.kind !== 'text' && !s.t.n) { s.kind = 'text'; s.v = []; s.words = 0; for (const q of vars) if (q.id === id) q.kind = 'text'; }
      if (s.kind === 'text') { s.text(now, v); changes += 8; }
    } else bad++;
  }
  if (bad) notes.push(`${bad.toLocaleString('en-US')} value${bad === 1 ? '' : 's'} could not be read and ${bad === 1 ? 'is' : 'are'} left out.`);
  if (!nt) { times[0] = 0; nt = 1; notes.push('The file has signals but no recorded values.'); }
  if (cut) notes.push('The file is too large to hold completely: the waves stop early. Dump fewer signals or a shorter time to see the rest.');
  return {
    format: 'VCD', sec, scopes, vars, notes, info, cut, changes,
    times: times.slice(0, nt), start: times[0], end: times[nt - 1],
    signals: (ids) => ids.map((i) => { const s = builders[i]; return s.done(); }),
    // Is this array the reader's own, not a copy made for the caller?
    owns: (i, a) => { const s = builders[i]; return s.t.a === a || s.v.a === a || (s.xz !== null && s.xz.a === a); },
    count: builders.length,
  };
}
