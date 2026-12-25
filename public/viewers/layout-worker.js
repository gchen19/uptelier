// Owns the layout: reads the file, keeps the shapes, draws pictures and answers
// questions about places, so the page never waits. Messages in and out are
// described next to each case below.
import { parseGds, isGds } from './layout-gds.js';
import { parseOasis, isOasis } from './layout-oasis.js';
import { parseLef, parseDef } from './layout-lefdef.js';
import { LayoutBuilder } from './layout-geom.js';
import { parseLyrdb } from './lyrdb-parse.js';
import { inflateGzip, isGzip } from './unpack.js';
import { layerStyles, parseLyp, hex } from './layout-style.js';
import { layerCounts, children } from './layout-geom.js';
import { Render, pick, snap, annotations, instName } from './layout-raster.js';

const MAX_MS = 8000; // for one picture
const PLANES = 160e6; // bytes for the bit planes of one picture

let lay = null, job = null, pending = null, running = false;
const text = (b) => new TextDecoder('latin1').decode(b);

function load({ bytes, ext, lyp, lefs, name }) {
  const progress = (f) => postMessage({ type: 'progress', f });
  let b = new Uint8Array(bytes);
  if (isGzip(b)) b = inflateGzip(b);
  // A rule-check report whose layout is not at hand: its places on an empty page.
  if (ext === 'none') { const e = new LayoutBuilder(0.001); e.cells[e.cell(name || 'TOP')].defined = true; lay = e.finish(); } else if (!b.length) throw new Error('This file is empty.');
  else if (isGds(b)) lay = parseGds(b, progress);
  else if (isOasis(b)) lay = parseOasis(b, progress);
  else if (ext === 'lef') lay = parseLef(text(b), progress);
  else if (ext === 'def') lay = parseDef(text(b), (lefs || []).map((x) => text(x)), progress);
  else throw Object.assign(new Error('This is not a GDSII or OASIS file.'), { useSource: b.length < 1e6 && !b.subarray(0, 4000).includes(0) });
  const st = layerStyles(lay.layers, { cellNames: lay.cells.map((c) => c.name), lyp: lyp ? parseLyp(new TextDecoder().decode(lyp)) : null });
  postMessage({
    type: 'loaded', um: lay.um, kind: lay.kind || '', pdk: st.pdk, notes: lay.notes, missing: lay.missing.slice(0, 50), missingCount: lay.missing.length, stats: lay.stats || null, info: lay.info || null,
    layers: lay.layers.map((l, i) => ({ layer: l.layer, datatype: l.datatype, text: !!l.text, ...st.styles[i] })),
    cells: lay.cells.map((c) => (c.hidden || c.kind === 'via' ? null : { name: c.name, box: c.box, flat: c.flat, depth: c.depth, loose: c.loose, size: c.size || null, kids: c.refs.length > 0 })),
    tops: lay.tops,
  });
}

function pump() {
  running = false;
  let done = true, spent = 0;
  try {
    if (!job) { if (!pending) return; const q = pending; pending = null; job = { q, shown: 0 }; job = start(q); }
    done = job.r.step(40);
    spent = performance.now() - job.t0;
    // Some layouts can't be finished in any reasonable time (arrays of arrays of
    // tiny cells all over each other): show what there is and say so.
    const enough = !done && spent > MAX_MS;
    if (done || enough || (!pending && spent - job.shown > 700)) {
      job.shown = spent;
      send(job, !done && !enough, enough);
    }
    if (enough) done = true;
  } catch (err) {
    // Out of memory, mostly: the page asks again for a smaller picture.
    postMessage({ type: 'failed', id: job.q.id, message: (err && err.message) || String(err) });
    done = true;
  }
  // A newer view replaces this one, but only once it has had a fair chance:
  // otherwise nothing would ever be finished during a long pan.
  if (done || (pending && spent > 500)) job = null;
  if (job || pending) again();
}
// Let messages in between two slices of work. setTimeout is throttled to 4 ms.
const chan = new MessageChannel();
chan.port1.onmessage = pump;
function again() { if (!running) { running = true; chan.port2.postMessage(0); } }

function start(q) {
  // Three planes per layer: with hundreds of layers a full-size picture would
  // take more memory than a phone has.
  const n = lay.cells[q.root].sub.reduce((s, l) => s + (q.visible[l.li] ? 1 : 0), 0) || 1;
  q.k = Math.min(q.k, Math.sqrt(PLANES * 8 / 3 / n / (q.w * q.h)));
  const k = q.k, v = { scale: q.view.scale * k, tx: q.view.tx * k, ty: q.view.ty * k };
  return { q, v, t0: performance.now(), shown: 0, r: new Render(lay, q.root, q.visible, v, Math.max(1, Math.round(q.w * k)), Math.max(1, Math.round(q.h * k))) };
}
function send(j, partial, cut) {
  const { q, r, v } = j;
  const px = r.r.compose(q.order, hex(q.bg), v.tx, v.ty);
  const notes = annotations(lay, q.root, q.visible, q.view, q.w, q.h, { labels: q.labels, cells: q.cells });
  postMessage({ type: 'pixels', id: q.id, px, w: r.r.w, h: r.r.h, view: q.view, k: q.k, notes, partial, cut: !!cut, shapes: r.shapes, ms: performance.now() - j.t0 }, [px.buffer]);
}

onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === 'load') load(m); // -> progress*, loaded | error
    else if (m.type === 'report') { // a .lyrdb -> what parseLyrdb says
      let b = new Uint8Array(m.bytes);
      if (isGzip(b)) b = inflateGzip(b);
      if (b.length > 2e8) throw new Error('This report is too large to open on this device.');
      const r = parseLyrdb(new TextDecoder().decode(b));
      postMessage({ type: 'answer', id: m.id, value: r }, [r.cat.buffer, r.cell.buffer, r.rings.buffer, r.kinds.buffer, r.ends.buffer, r.pts.buffer]);
    } else if (m.type === 'view') { pending = m; again(); } // -> pixels (maybe several, the last one complete)
    else if (m.type === 'counts') postMessage({ type: 'answer', id: m.id, value: [...layerCounts(lay, m.root)] });
    else if (m.type === 'children') postMessage({ type: 'answer', id: m.id, value: children(lay, m.cell).filter(([c]) => lay.cells[c].kind !== 'via') });
    else if (m.type === 'pick') {
      const value = pick(lay, m.root, m.visible, m.x, m.y, m.tol).map((s) => {
        const inst = instName(lay, m.root, s.path);
        // Names of the cells on the way down, for "in A / B / C".
        const path = [];
        let c = m.root;
        for (const i of s.path) { c = lay.cells[c].refs[i]; path.push(lay.cells[c].name); }
        return { li: s.li, kind: s.kind, area: s.area, xy: Array.from(s.xy), inst, path };
      });
      postMessage({ type: 'answer', id: m.id, value });
    } else if (m.type === 'snap') postMessage({ type: 'answer', id: m.id, value: snap(lay, m.root, m.visible, m.x, m.y, m.tol) });
  } catch (err) {
    const oom = err instanceof RangeError;
    const message = oom ? `This ${m.type === 'report' ? 'report' : 'layout'} needs more memory than this device gives a page.` : (err && err.message) || String(err);
    postMessage(m.type === 'load' ? { type: 'error', message, useSource: !!(err && err.useSource) } : { type: 'answer', id: m.id, value: null, error: message });
  }
};
