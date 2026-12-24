// Reads a waveform file and hands out the changes of single signals on request.
import { parseVcd, isVcd } from './wave-vcd.js';
import { parseFst, isFst } from './wave-fst.js';
import { inflateGzip, isGzip } from './unpack.js';

let w = null;
onmessage = ({ data: m }) => {
  try {
    if (m.type === 'load') {
      let b = new Uint8Array(m.bytes);
      if (!b.length) throw new Error('This file is empty: the simulation has not written anything yet.');
      if (isGzip(b)) b = inflateGzip(b);
      if (isFst(b) || b[0] === 254) w = parseFst(b);
      else if (isVcd(b)) w = parseVcd(b, (f) => postMessage({ type: 'progress', f }));
      else throw new Error(m.ext === 'fst' ? 'This is not an FST file this viewer can read. Run "fst2vcd file.fst -o file.vcd" and open the .vcd.' : 'This is not a VCD file.');
      const { format, sec, scopes, vars, notes, info, start, end, cut } = w;
      const times = w.times.slice();
      postMessage({ type: 'loaded', format, sec, scopes, vars, notes, info, start, end, cut, times }, [times.buffer]);
    } else if (m.type === 'signals') {
      // One at a time, so a broken signal doesn't take the others with it.
      for (const id of m.ids) {
        let sig = null, error = '';
        try { sig = w.signals([id])[0]; } catch (e) { error = e.message; }
        // Handed over instead of copied: a clock can have millions of edges. What
        // the VCD reader still holds itself has to be copied once.
        const give = [];
        if (sig) for (const k of ['t', 'v', 'xz']) if (sig[k] && sig[k].buffer) { if (w.format === 'VCD' && w.owns(id, sig[k])) sig[k] = sig[k].slice(); give.push(sig[k].buffer); }
        postMessage({ type: 'signal', id, sig, error }, give);
      }
    }
  } catch (e) {
    const hint = m.ext === 'fst' && /damaged/.test(e.message) ? ' If other tools open it, run "fst2vcd" on it and open the .vcd.' : '';
    postMessage({ type: 'error', message: e instanceof RangeError ? 'These waves need more memory than this device gives a page. Dump fewer signals or a shorter time.' : e.message + hint });
  }
};
