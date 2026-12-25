// Holds the design, so that a phone's page never walks all of it.
//   in  { id, cmd, … }   out { id, data } | { id, error }
import { parseNextpnr, parseExport, looksLikeFloorplan, nextpnrPaths, build, pathList, describe, find, MAX_FILE } from './floorplan-parse.js';

let d = null;
const commands = {
  open: ({ bytes }) => {
    if (bytes.byteLength > MAX_FILE) throw new Error('This design is too large to open here.');
    const text = new TextDecoder().decode(bytes);
    if (looksLikeFloorplan(text)) d = parseExport(text); else {
      let j;
      try { j = JSON.parse(text); } catch (_) { throw new Error('This file is not complete JSON.'); }
      d = parseNextpnr(j);
    }
    return { ...build(d), paths: pathList(d) };
  },
  // A file that may be nextpnr's report of this design.
  report: ({ bytes }) => {
    let j;
    try { j = JSON.parse(new TextDecoder().decode(bytes)); } catch (_) { return null; }
    const r = nextpnrPaths(j, d);
    if (!r) return null;
    if (!r.stale) d.paths = r.paths;
    return { stale: r.stale, paths: r.stale ? [] : pathList(d) };
  },
  cell: ({ i }) => describe(d, i),
  names: ({ list }) => list.map((i) => (d.cells[i] ? d.cells[i].name : '')),
  find: ({ query }) => find(d, query),
};
self.onmessage = ({ data }) => {
  try { postMessage({ id: data.id, data: commands[data.cmd](data) }); } catch (e) { postMessage({ id: data.id, error: (e && e.message) || String(e) }); }
};
