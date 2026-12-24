// The decompressors chip files carry inside them, in plain JS so a worker can
// use them synchronously and a test can run them in Node: deflate (OASIS
// CBLOCKs, FST), LZ4 and FastLZ blocks (FST).
//
// Every caller knows how large the result must be, and gets an error instead of
// more memory when the data says otherwise: the files are untrusted.

const bad = (what) => new Error(`The file is damaged (${what}).`);

const LEN_BASE = new Uint16Array([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]);
const LEN_EXTRA = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]);
const DIST_BASE = new Uint16Array([1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]);
const DIST_EXTRA = new Uint8Array([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]);
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Code lengths -> one flat table indexed by the next `bits` input bits:
// entry = symbol << 4 | length, 0 = no such code.
function table(lens, n) {
  let bits = 0;
  const count = new Uint16Array(16);
  for (let i = 0; i < n; i++) { count[lens[i]]++; if (lens[i] > bits) bits = lens[i]; }
  if (!bits) return { t: new Uint32Array(1), bits: 0 };
  const next = new Uint16Array(17);
  count[0] = 0;
  for (let i = 1, code = 0; i <= 15; i++) { code = (code + count[i - 1]) << 1; next[i] = code; }
  const size = 1 << bits;
  const t = new Uint32Array(size);
  for (let s = 0; s < n; s++) {
    const l = lens[s];
    if (!l) continue;
    let c = next[l]++, r = 0;
    for (let i = 0; i < l; i++) { r = (r << 1) | (c & 1); c >>= 1; }
    for (let i = r; i < size; i += 1 << l) t[i] = (s << 4) | l;
  }
  return { t, bits };
}

let fixed = null;
function fixedTables() {
  if (!fixed) {
    const l = new Uint8Array(288);
    l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288);
    fixed = { lit: table(l, 288), dist: table(new Uint8Array(30).fill(5), 30) };
  }
  return fixed;
}

// Raw deflate. size: the exact length of the result.
export function inflateRaw(src, size) {
  // Deflate cannot do better than 1032:1, so a bigger claim is a lie, and
  // refusing it here keeps a tiny file from allocating gigabytes.
  if (!(size >= 0) || size > src.length * 1032 + 1024) throw bad('compressed block size');
  const out = new Uint8Array(size);
  let ip = 0, op = 0, hold = 0, nb = 0;
  const end = src.length;
  const need = (n) => { while (nb < n) { if (ip >= end) throw bad('compressed block ends early'); hold |= src[ip++] << nb; nb += 8; } };
  const take = (n) => { if (!n) return 0; need(n); const v = hold & ((1 << n) - 1); hold >>>= n; nb -= n; return v; };
  let last = 0;
  while (!last) {
    last = take(1);
    const type = take(2);
    if (type === 0) {
      hold = 0; ip -= nb >> 3; nb = 0; // whole bytes still held go back
      if (ip + 4 > end) throw bad('compressed block ends early');
      const len = src[ip] | (src[ip + 1] << 8);
      ip += 4;
      if (ip + len > end || op + len > size) throw bad('stored block');
      out.set(src.subarray(ip, ip + len), op);
      ip += len; op += len;
      continue;
    }
    if (type === 3) throw bad('compressed block type');
    let lit, dist;
    if (type === 1) ({ lit, dist } = fixedTables());
    else {
      const hl = take(5) + 257, hd = take(5) + 1, hc = take(4) + 4;
      const cl = new Uint8Array(19);
      for (let i = 0; i < hc; i++) cl[CL_ORDER[i]] = take(3);
      const ct = table(cl, 19), cm = (1 << ct.bits) - 1;
      const lens = new Uint8Array(hl + hd);
      for (let i = 0; i < hl + hd;) {
        while (nb < ct.bits && ip < end) { hold |= src[ip++] << nb; nb += 8; }
        const e = ct.t[hold & cm], l = e & 15;
        if (!l || l > nb) throw bad('compressed block');
        hold >>>= l; nb -= l;
        const s = e >> 4;
        if (s < 16) { lens[i++] = s; continue; }
        let rep, v = 0;
        if (s === 16) { if (!i) throw bad('compressed block'); v = lens[i - 1]; rep = 3 + take(2); } else if (s === 17) rep = 3 + take(3);
        else rep = 11 + take(7);
        if (i + rep > hl + hd) throw bad('compressed block');
        while (rep--) lens[i++] = v;
      }
      lit = table(lens, hl);
      dist = table(lens.subarray(hl), hd);
    }
    const lt = lit.t, lb = lit.bits, lm = (1 << lb) - 1, dt = dist.t, db = dist.bits, dm = (1 << db) - 1;
    for (;;) {
      while (nb < lb && ip < end) { hold |= src[ip++] << nb; nb += 8; }
      let e = lt[hold & lm], l = e & 15;
      if (!l || l > nb) throw bad('compressed block');
      hold >>>= l; nb -= l;
      const s = e >> 4;
      if (s < 256) { if (op >= size) throw bad('compressed block is longer than it says'); out[op++] = s; continue; }
      if (s === 256) break;
      if (s > 285) throw bad('compressed block');
      const len = LEN_BASE[s - 257] + take(LEN_EXTRA[s - 257]);
      while (nb < db && ip < end) { hold |= src[ip++] << nb; nb += 8; }
      e = dt[hold & dm]; l = e & 15;
      if (!l || l > nb) throw bad('compressed block');
      hold >>>= l; nb -= l;
      const ds = e >> 4;
      if (ds > 29) throw bad('compressed block');
      const d = DIST_BASE[ds] + take(DIST_EXTRA[ds]);
      if (d > op || op + len > size) throw bad('compressed block');
      if (d >= len) { out.copyWithin(op, op - d, op - d + len); op += len; } else for (let i = 0; i < len; i++, op++) out[op] = out[op - d];
    }
  }
  if (op !== size) throw bad('compressed block is shorter than it says');
  return out;
}

export function inflateZlib(src, size) {
  if (src.length < 6 || (src[0] & 15) !== 8 || ((src[0] << 8) | src[1]) % 31) throw bad('zlib header');
  return inflateRaw(src.subarray(2), size);
}

export const isGzip = (b) => b.length > 18 && b[0] === 0x1f && b[1] === 0x8b && b[2] === 8;
// One gzip member; its length is in the trailer unless the caller knows it.
export function inflateGzip(src, size) {
  if (!isGzip(src)) throw bad('gzip header');
  const flags = src[3];
  let p = 10;
  if (flags & 4) p += 2 + (src[p] | (src[p + 1] << 8));
  if (flags & 8) { while (p < src.length && src[p]) p++; p++; }
  if (flags & 16) { while (p < src.length && src[p]) p++; p++; }
  if (flags & 2) p += 2;
  if (size === undefined) {
    const n = src.length;
    size = (src[n - 4] | (src[n - 3] << 8) | (src[n - 2] << 16) | (src[n - 1] << 24)) >>> 0;
  }
  if (size > 1.5e9) throw new Error('This compressed file unpacks to more than 1.5 GB, which is too much for this device.');
  return inflateRaw(src.subarray(p), size);
}

// An LZ4 block (no frame header).
export function lz4Block(src, size) {
  if (!(size >= 0) || size > src.length * 256 + 64) throw bad('LZ4 block size');
  const out = new Uint8Array(size);
  let ip = 0, op = 0;
  const end = src.length;
  while (ip < end && op < size) {
    const tok = src[ip++];
    let len = tok >> 4;
    if (len === 15) { let b; do { if (ip >= end) throw bad('LZ4 block'); b = src[ip++]; len += b; } while (b === 255); }
    if (ip + len > end || op + len > size) throw bad('LZ4 block');
    for (let i = 0; i < len; i++) out[op++] = src[ip++];
    if (ip >= end || op >= size) break;
    const d = src[ip] | (src[ip + 1] << 8);
    ip += 2;
    len = tok & 15;
    if (len === 15) { let b; do { if (ip >= end) throw bad('LZ4 block'); b = src[ip++]; len += b; } while (b === 255); }
    len += 4;
    if (!d || d > op || op + len > size) throw bad('LZ4 block');
    for (let i = 0; i < len; i++, op++) out[op] = out[op - d];
  }
  if (op !== size) throw bad('LZ4 block');
  return out;
}

// A FastLZ block, level 1 or 2 (the level is in the first byte's top bits).
export function fastLz(src, size) {
  if (!(size >= 0) || size > src.length * 264 + 64) throw bad('FastLZ block size');
  const out = new Uint8Array(size);
  const level = (src[0] >> 5) + 1;
  if (level > 2) throw bad('FastLZ level');
  let ip = 0, op = 0;
  const end = src.length;
  let ctrl = src[ip++] & 31;
  for (;;) {
    if (ctrl >= 32) {
      let len = (ctrl >> 5) - 1;
      let ofs = (ctrl & 31) << 8;
      if (len === 6) {
        if (level === 1) len += src[ip++];
        else { let b; do { if (ip >= end) throw bad('FastLZ block'); b = src[ip++]; len += b; } while (b === 255); }
      }
      const code = src[ip++];
      let d = ofs + code + 1;
      if (level === 2 && code === 255 && ofs === (31 << 8)) { ofs = (src[ip] << 8) | src[ip + 1]; ip += 2; d = ofs + 8191 + 1; }
      len += 3;
      if (d > op || op + len > size) throw bad('FastLZ block');
      for (let i = 0; i < len; i++, op++) out[op] = out[op - d];
    } else {
      const len = ctrl + 1;
      if (ip + len > end || op + len > size) throw bad('FastLZ block');
      for (let i = 0; i < len; i++) out[op++] = src[ip++];
    }
    if (ip >= end || op >= size) break;
    ctrl = src[ip++];
  }
  if (op !== size) throw bad('FastLZ block');
  return out;
}
