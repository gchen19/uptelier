// A small zip reader: the listing from the central directory, and one entry at
// a time, unpacked by the browser's own DecompressionStream. Pure, no deps.
//
// The archive is untrusted. Sizes in it are only claims, so unpacking counts
// the bytes that actually come out and stops at the caller's limit: a bomb
// costs that much memory and no more. Nothing is ever unpacked for the listing.

export const MAX_ENTRIES = 20000;

export class ZipError extends Error {}

export function isZip(bytes) {
  return bytes.length > 21 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5);
}

// -> { entries: [{ name, dir, size, packed, method, offset, encrypted, date }], more }
export function listZip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let e = -1;
  for (let i = bytes.length - 22, stop = Math.max(0, i - 65536); i >= stop; i--) if (v.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new ZipError('This zip is cut short or damaged.');
  let total = v.getUint16(e + 10, true), at = v.getUint32(e + 16, true);
  if (at === 0xffffffff || total === 0xffff) {
    // zip64: the real numbers sit in another record, found through a locator.
    // Without a locator the numbers are what they say (65,535 files exactly).
    const loc = e - 20;
    if (loc >= 0 && v.getUint32(loc, true) === 0x07064b50) {
      const r = Number(v.getBigUint64(loc + 8, true));
      if (r + 56 > bytes.length || v.getUint32(r, true) !== 0x06064b50) throw new ZipError('This zip is damaged.');
      total = Number(v.getBigUint64(r + 32, true)); at = Number(v.getBigUint64(r + 48, true));
    } else if (at === 0xffffffff) throw new ZipError('This zip is damaged.');
  }
  // Something in front of the zip (a self-extracting stub, a mail header) shifts
  // every offset in it. The directory ends where the end record starts.
  let shift = 0;
  if (at + 4 > bytes.length || v.getUint32(at, true) !== 0x02014b50) {
    const real = e - v.getUint32(e + 12, true);
    if (real > at && v.getUint32(real, true) === 0x02014b50) { shift = real - at; at = real; }
  }
  const entries = [];
  const utf8 = new TextDecoder(), cut = Math.min(total, MAX_ENTRIES);
  for (let n = 0; n < cut; n++) {
    if (at + 46 > bytes.length || v.getUint32(at, true) !== 0x02014b50) {
      if (!entries.length) throw new ZipError('This zip is damaged.');
      break;
    }
    const flags = v.getUint16(at + 8, true), nl = v.getUint16(at + 28, true), xl = v.getUint16(at + 30, true), cl = v.getUint16(at + 32, true);
    let packed = v.getUint32(at + 20, true), size = v.getUint32(at + 24, true), offset = v.getUint32(at + 42, true);
    const xEnd = Math.min(bytes.length, at + 46 + nl + xl);
    for (let x = at + 46 + nl; x + 4 <= xEnd;) {
      const id = v.getUint16(x, true), len = v.getUint16(x + 2, true);
      if (id === 1) {
        let q = x + 4;
        const big = () => { if (q + 8 > xEnd) return 0; const b = Number(v.getBigUint64(q, true)); q += 8; return b; };
        if (size === 0xffffffff) size = big();
        if (packed === 0xffffffff) packed = big();
        if (offset === 0xffffffff) offset = big();
      }
      x += 4 + len;
    }
    const name = utf8.decode(bytes.subarray(at + 46, at + 46 + nl)).replace(/\\/g, '/');
    const d = v.getUint16(at + 14, true), t = v.getUint16(at + 12, true);
    entries.push({
      name, dir: name.endsWith('/'), size, packed, offset: offset + shift, method: v.getUint16(at + 10, true), encrypted: !!(flags & 1),
      date: d ? `${1980 + (d >> 9)}-${String((d >> 5) & 15).padStart(2, '0')}-${String(d & 31).padStart(2, '0')} ${String(t >> 11).padStart(2, '0')}:${String((t >> 5) & 63).padStart(2, '0')}` : '',
    });
    at += 46 + nl + xl + cl;
  }
  return { entries, more: Math.max(0, total - entries.length) };
}

// Unpack one entry, at most `max` bytes. Throws when it would be more.
export async function readEntry(bytes, entry, max) {
  if (entry.encrypted) throw new ZipError(`${entry.name} is encrypted`);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const o = entry.offset;
  if (o + 30 > bytes.length || v.getUint32(o, true) !== 0x04034b50) throw new ZipError(`${entry.name} is damaged`);
  const from = o + 30 + v.getUint16(o + 26, true) + v.getUint16(o + 28, true);
  const data = bytes.subarray(from, Math.min(bytes.length, from + entry.packed));
  if (entry.method === 0) {
    if (data.length > max) throw new ZipError(`${entry.name} is too large`);
    return data.slice();
  }
  if (entry.method !== 8) throw new ZipError(`${entry.name} uses a compression this viewer can't read`);
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const parts = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) throw Object.assign(new ZipError(`${entry.name} unpacks to more than ${Math.round(max / 1e6)} MB`), { tooBig: true });
      parts.push(value);
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    throw e instanceof ZipError ? e : new ZipError(`${entry.name} is damaged`);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
