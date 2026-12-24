// Parses off the main thread and keeps the file: columns are cut out of it as
// they are asked for (plot.js is the other end).
import { parseRaw, parseTouchstone, touchstonePlot } from './plot-parse.js';

let plots = null;

export function load({ kind, buf, ports }) {
  plots = kind === 'touchstone' ? [touchstonePlot(parseTouchstone(new TextDecoder().decode(buf), { ports }))] : parseRaw(buf);
  return plots.map(({ xs, column, ...meta }) => ({ ...meta, xs: xs().slice() }));
}
export function column({ plot, index }) { const c = plots[plot].column(index); return { re: c.re.slice(), im: c.im ? c.im.slice() : null }; }

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = (e) => {
    const { id, op, ...arg } = e.data;
    try {
      const r = op === 'load' ? load(arg) : column(arg);
      const move = op === 'load' ? r.map((p) => p.xs.buffer) : [r.re.buffer, ...(r.im ? [r.im.buffer] : [])];
      self.postMessage({ id, result: r }, move);
    } catch (err) {
      self.postMessage({ id, error: err && err.name === 'RangeError' ? 'This file is too large for this device’s memory.' : (err && err.message) || String(err) });
    }
  };
}
