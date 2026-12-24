// Parses a toolpath off the page; see gcode-parse.js.
import { parseGcode } from './gcode-parse.js';

self.onmessage = (e) => {
  try {
    const r = parseGcode(new Uint8Array(e.data.bytes), { onProgress: (f) => self.postMessage({ progress: f }) });
    self.postMessage({ result: r }, [r.positions.buffer, r.kinds.buffer, r.lines.buffer, r.offsets.buffer, r.times.buffer]);
  } catch (err) { self.postMessage({ error: String((err && err.message) || err) }); }
};
