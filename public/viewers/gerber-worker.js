// Parses fabrication files off the main thread. One request per worker: the
// page terminates it when the viewer closes.
//   in   { files: [{ name, bytes: ArrayBuffer }] } | { zip: ArrayBuffer, board? }
//   out  { progress } …, then { board } | { listing } | { error }
// A zip answers with its listing too, and with the names of the boards in it.
import { loadBoard, maybeLayer, sniff, groupBoards, MAX_LAYERS } from './gerber-board.js';
import { listZip, readEntry } from './zip-read.js';

const MAX_ONE = 80e6;    // one unpacked layer
const MAX_ALL = 240e6;   // everything unpacked from one zip

const progress = (text) => postMessage({ progress: text });

async function fromZip(buf, want) {
  const bytes = new Uint8Array(buf);
  const { entries, more } = listZip(bytes);
  const listing = { entries: entries.slice(0, 5000), more: more + Math.max(0, entries.length - 5000), count: entries.length + more, files: entries.filter((e) => !e.dir).length + more, bytes: entries.reduce((n, e) => n + e.size, 0) };
  const candidates = entries.filter((e) => !e.dir && e.size > 0 && maybeLayer(e.name));
  const groups = groupBoards(candidates.map((e) => e.name));
  const group = groups.find((g) => g.name === want) || groups[0];
  const names = new Set(group.files);
  const files = [], skipped = [];
  const seen = new Set(); // a zip may hold one name twice; the viewer tells layers apart by it
  let left = MAX_ALL;
  // Small ones first: a huge file must not use up the room for the real layers.
  for (const e of candidates.sort((a, b) => a.size - b.size)) {
    if (!names.has(e.name)) continue;
    if (files.length >= MAX_LAYERS) { skipped.push({ name: e.name, why: 'too many layers' }); continue; }
    progress(`Unpacking ${e.name.replace(/^.*\//, '')}`);
    const cap = Math.min(MAX_ONE, left);
    if (cap <= 0) { skipped.push({ name: e.name, why: 'not unpacked: the zip is too large' }); continue; }
    try {
      const b = await readEntry(bytes, e, cap);
      left -= b.length;
      if (!sniff(b)) continue;
      let name = e.name;
      for (let n = 2; seen.has(name); n++) name = `${e.name} (${n})`;
      seen.add(name);
      files.push({ name, bytes: b });
    } catch (err) {
      if (err.tooBig) left -= cap; // that much was unpacked before it was given up
      skipped.push({ name: e.name, why: err.message });
    }
  }
  return { listing, files, skipped, boards: groups.length > 1 ? groups.map((g) => g.name) : [], boardName: group.name };
}

self.onmessage = async ({ data }) => {
  try {
    let files, extra = {}, skipped = [];
    for (const b of data.zip ? [data.zip] : data.files.map((f) => f.bytes)) if (!b.byteLength && !(data.files && data.files.length > 1)) throw new Error('This file is empty.');
    if (data.zip) {
      const z = await fromZip(data.zip, data.board);
      files = z.files; skipped = z.skipped;
      extra = { listing: z.listing, boards: z.boards, boardName: z.boardName };
      if (!files.length) { postMessage({ ...extra, skipped }); return; }
    } else files = data.files.map((f) => ({ name: f.name, bytes: new Uint8Array(f.bytes) }));
    const board = loadBoard(files, {
      onProgress: (name, i, n) => progress(n > 1 ? `Reading layer ${i + 1} of ${n}` : 'Reading the layer'),
    });
    board.skipped.push(...skipped);
    if (!board.layers.length && !data.zip) throw new Error(board.skipped[0] ? board.skipped[0].why === 'not a layer' ? 'This is not a Gerber or drill file.' : board.skipped[0].why : 'Nothing to show.');
    postMessage({ ...extra, board }, board.layers.flatMap((l) => [l.ops.buffer, l.ints.buffer, l.nums.buffer]));
  } catch (e) {
    postMessage({ error: (e && e.message) || String(e) });
  }
};
