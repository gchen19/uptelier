// Parses a drawing off the page; see dxf-parse.js.
import { parseDxf } from './dxf-parse.js';

self.onmessage = (e) => {
  try {
    const r = parseDxf(new Uint8Array(e.data.bytes));
    const move = [];
    for (const s of r.spaces) { for (const b of s.batches) move.push(b.ops.buffer); for (const h of s.hatches) move.push(h.ops.buffer); move.push(s.snaps.at.buffer, s.snaps.meta.buffer); }
    self.postMessage({ result: r }, move);
  } catch (err) { self.postMessage({ error: String((err && err.message) || err) }); }
};
