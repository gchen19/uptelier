'use strict';

// Reading an agent's append-only JSONL transcript for the chat view, a piece
// at a time and off the event loop (this process also carries every
// terminal). Shared by the Claude reader and lib/agents/*.
//
// readJsonl(file, offset, normalize, prefilter)
//   offset     byte to resume from; negative = first load, the file's tail.
//   normalize  parsed entry -> display events.
//   prefilter  RegExp a line must match to be parsed at all (optional).
// -> { events, offset, size, truncatedHead, reset, pending }
//   Only complete lines are consumed; `offset` is where to resume. pending:
//   what follows is a line still being written, so there is no point in
//   asking again at once.

const fs = require('fs');

const TAIL_BYTES = 1536 * 1024;        // a first load reads this much of the end...
const TAIL_MAX = 24 * 1024 * 1024;     // ...and up to this much when that shows nothing
const CHUNK_MAX = 4 * 1024 * 1024;     // one poll reads this much, or one longer line
const LINE_MAX = 32 * 1024 * 1024;     // a line longer than this is skipped, and said so
const NL = 10;

async function readAt(fh, pos, len) {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, pos + got);
    if (!bytesRead) break; // shrank meanwhile
    got += bytesRead;
  }
  return got === len ? buf : buf.subarray(0, got);
}

async function findNewline(fh, pos, size) {
  while (pos < size) {
    const buf = await readAt(fh, pos, Math.min(CHUNK_MAX, size - pos));
    if (!buf.length) return -1;
    const i = buf.indexOf(NL);
    if (i >= 0) return pos + i;
    pos += buf.length;
  }
  return -1;
}

function parseLines(buf, from, to, normalize, prefilter) {
  const events = [];
  for (const line of buf.toString('utf8', from, to).split('\n')) {
    if (!line || (prefilter && !prefilter.test(line))) continue;
    // One odd entry (cut, or a shape nobody foresaw) must not hide the rest.
    try { for (const ev of normalize(JSON.parse(line))) events.push(ev); } catch (_) { /* skip it */ }
  }
  return events;
}

const skipped = (at, bytes) => ({
  k: 'note', id: `skip:${at}`, ts: '', text: `An entry too large to show was skipped${bytes ? ` (${Math.round(bytes / 1048576)} MB)` : ''}`,
});

async function readJsonl(file, offset, normalize, prefilter) {
  let fh;
  try { fh = await fs.promises.open(file, 'r'); } catch (_) {
    return { events: [], offset: 0, size: 0, truncatedHead: false, reset: false, missing: true };
  }
  try {
    const size = (await fh.stat()).size;
    let start = Number.isFinite(offset) ? offset : -1;
    const reset = start > size; // file replaced or truncated
    const done = (events, at, truncatedHead, pending) => ({ events, offset: at, size, truncatedHead, reset, pending });
    if (reset || start < 0) {
      // One line can be bigger than the whole tail (a screenshot or a PDF the
      // agent read): look further back until something can be shown.
      for (let tail = TAIL_BYTES; ; tail *= 2) {
        start = Math.max(0, size - tail);
        const buf = await readAt(fh, start, size - start);
        const last = buf.lastIndexOf(NL);
        const from = start > 0 ? buf.indexOf(NL) + 1 : 0; // the first line there is cut
        const events = last > from ? parseLines(buf, from, last, normalize, prefilter) : [];
        if (events.length || start === 0 || tail >= TAIL_MAX) {
          const at = start + last + 1;
          // Rather than an empty page, which reads as "nothing was said yet".
          if (!events.length && start > 0 && from > last) events.push(skipped(start));
          return done(events, at, start > 0, at < size);
        }
      }
    }
    if (start === size) return done([], size, false, false);
    let buf = await readAt(fh, start, Math.min(size - start, CHUNK_MAX));
    let last = buf.lastIndexOf(NL);
    if (last < 0) {
      const end = await findNewline(fh, start + buf.length, size);
      if (end < 0) return done([], start, false, true);
      if (end - start > LINE_MAX) {
        return done([skipped(start, end - start)], end + 1, false, false);
      }
      buf = await readAt(fh, start, end - start + 1);
      last = buf.lastIndexOf(NL);
      if (last < 0) return done([], start, false, true);
    }
    const at = start + last + 1;
    return done(parseLines(buf, 0, last, normalize, prefilter), at, false, at < size && start + buf.length >= size);
  } finally { await fh.close(); }
}

module.exports = { readJsonl, TAIL_BYTES, TAIL_MAX, CHUNK_MAX, LINE_MAX };
