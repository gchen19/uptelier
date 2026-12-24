// Opening an Office file: a zip of XML parts tied together by relationship
// files. Shared by slides, spreadsheets and documents.
import { unzipSync } from '../vendor/fflate/fflate.js';
import { parseXml, kids } from './xml.js';

// Files are untrusted: a small zip can claim to hold terabytes. fflate allocates
// what the directory declares and never writes past it, so checking the declared
// sizes is enough to bound memory.
const MAX_ENTRIES = 20000;
const MAX_PART = 200 * 1024 * 1024;
const MAX_TOTAL = 600 * 1024 * 1024;

export function openZip(buf, what = 'file') {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const sizes = new Map();
  let total = 0;
  // The old binary formats (and password-protected new ones) are OLE containers.
  if (u8[0] === 0xd0 && u8[1] === 0xcf) throw new Error(`This ${what} is in the old binary format or is password-protected. Save it as a current format without a password.`);
  try {
    unzipSync(u8, { filter: (f) => { sizes.set(f.name, f.originalSize); total += f.originalSize; return false; } });
  } catch (e) {
    throw new Error(`This isn't a valid ${what} (the zip container can't be read)`);
  }
  if (sizes.size > MAX_ENTRIES || total > MAX_TOTAL) throw new Error(`This ${what} unpacks to more than a phone can hold. Use Download.`);
  const lower = new Map([...sizes.keys()].map((n) => [n.toLowerCase(), n]));
  const real = (n) => (sizes.has(n) ? n : lower.get(n.toLowerCase()));
  function bytes(name) {
    const r = real(name.replace(/^\//, ''));
    if (r === undefined) return null;
    if (sizes.get(r) > MAX_PART) throw new Error(`A part of this ${what} is too large to show here`);
    let out;
    try { out = unzipSync(u8, { filter: (f) => f.name === r })[r]; } catch (_) { throw new Error(`This ${what} is damaged or still being written (${r.split('/').pop()} can't be unpacked)`); }
    return out || null;
  }
  const text = (name) => { const b = bytes(name); return b ? new TextDecoder(utf(b)).decode(b) : null; };
  const xml = (name) => { const t = text(name); return t === null ? null : parseXml(t); };
  return { names: [...sizes.keys()], has: (n) => real(n) !== undefined, size: (n) => sizes.get(real(n)) || 0, bytes, text, xml };
}
function utf(b) { return b[0] === 0xff && b[1] === 0xfe ? 'utf-16le' : b[0] === 0xfe && b[1] === 0xff ? 'utf-16be' : 'utf-8'; }

// "ppt/slides/slide1.xml" + "../media/a.png" -> "ppt/media/a.png"
export function resolvePart(from, target) {
  if (target.startsWith('/')) return target.slice(1);
  const out = from.split('/').slice(0, -1);
  for (const p of target.split('/')) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
  return out.join('/');
}
// The relationships of a part: id -> { type, target, external }
export function relsOf(zip, part) {
  const cut = part.lastIndexOf('/') + 1;
  const x = zip.xml(`${part.slice(0, cut)}_rels/${part.slice(cut)}.rels`);
  const out = new Map();
  for (const r of x && x.kids[0] ? kids(x.kids[0], 'Relationship') : []) {
    const external = r.attrs.TargetMode === 'External';
    out.set(r.attrs.Id, {
      type: (r.attrs.Type || '').split('/').pop(), external,
      target: external ? r.attrs.Target || '' : resolvePart(part, r.attrs.Target || ''),
    });
  }
  return out;
}
