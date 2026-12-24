// KiCad 6 and later: schematics, boards, projects and drawing sheets, drawn by
// KiCanvas (vendor/ecadviewer.js).
import { mount as mountKicanvas } from '/vendor/ecadviewer.js?v=5';
import { EMPTY_PAGE, extOf, isLegacy, joinSheet, modernSheet, problem, subSheets } from './kicad-text.js';

// A KiCad project is a handful of files; a folder with hundreds of schematics is
// not one, and fetching them all would be a stall with nothing to show for it.
const MAX_SIBLINGS = 24;
// KiCanvas finds sub-sheets by file name, so a schematic needs those beside it.
// A project file has nothing to draw of its own. A board needs nothing, and a
// schematic beside it would be shown in its place.
const WANTS = { kicad_sch: ['kicad_sch'], kicad_pro: ['kicad_sch', 'kicad_pcb'] };

const source = (msg) => Object.assign(new Error(msg), { useSource: true });
const one = (n) => Math.round(n * 10) / 10;

export async function mount(body, ctx) {
  const sheetOnly = ctx.ext === 'kicad_wks';
  await ctx.css('ecad.css');
  let text = await ctx.text();
  if (sheetOnly) text = modernSheet(text);
  if (isLegacy(text)) throw source('This is a KiCad 5 or older file; showing the text. Open and save it in KiCad 6 or later to see it drawn');
  const bad = problem(text, ctx.ext);
  if (bad) throw new Error(`This file ${bad}. Source shows the text.`);

  const files = [];
  const dropped = [];
  const want = WANTS[ctx.ext] || [];
  if (want.length) {
    const names = (await ctx.siblings()).map((e) => e.name).filter((n) => n !== ctx.name && want.includes(extOf(n))).slice(0, MAX_SIBLINGS);
    const dec = new TextDecoder();
    const seen = new Set([ctx.name, ...names]); // paths from this folder
    // name: what KiCanvas finds it by, the one its parent sheet uses.
    const fetchAll = async (list) => {
      const good = [];
      for (const f of await Promise.all(list.map(async (x) => ({ ...x, bytes: await ctx.sibling(x.path) })))) {
        if (!f.bytes) continue;
        const t = dec.decode(f.bytes);
        if (isLegacy(t) || problem(t, extOf(f.path))) dropped.push(f.path); else good.push({ name: f.name, path: f.path, text: t });
      }
      files.push(...good.map(({ name, text: x }) => ({ name, text: x })));
      return good;
    };
    let level = await fetchAll(names.map((name) => ({ name, path: name })));
    if (ctx.ext === 'kicad_sch') level.push({ path: ctx.name, text });
    // Sheets kept in folders of their own, and what those contain.
    while (level.length) {
      const next = [];
      for (const s of level) {
        if (extOf(s.path) !== 'kicad_sch') continue;
        const dir = s.path.includes('/') ? s.path.slice(0, s.path.lastIndexOf('/')) : '';
        for (const as of subSheets(s.text)) {
          const at = joinSheet(dir, as);
          if (!at || seen.has(at) || extOf(at) !== 'kicad_sch' || seen.size > MAX_SIBLINGS) continue;
          seen.add(at);
          const taken = as === ctx.name || files.some((f) => f.name === as) || next.some((f) => f.name === as);
          next.push({ name: taken ? at : as, path: at });
        }
      }
      level = await fetchAll(next);
    }
  }
  if (ctx.ext === 'kicad_pro' && !files.length) throw source(dropped.length ? 'The files of this project are damaged; showing the project file' : 'No sheet or board next to this project; showing its settings');

  const own = sheetOnly ? { name: 'sheet.kicad_sch', text: EMPTY_PAGE } : { name: ctx.name, text };
  let k;
  try {
    k = await mountKicanvas(body, [own, ...files], { signal: ctx.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    console.warn('KiCanvas', e);
    // One of the others may be what it can't read.
    if (!files.length || ctx.ext === 'kicad_pro') throw new Error('This file could not be drawn: it is damaged, or uses something the viewer does not know yet. Source shows the text.');
    try { k = await mountKicanvas(body, [own], { signal: ctx.signal }); } catch (e2) {
      if (e2 && e2.name === 'AbortError') throw e2;
      throw new Error('This file could not be drawn: it is damaged, or uses something the viewer does not know yet. Source shows the text.');
    }
    dropped.push(...files.map((f) => f.name));
  }
  if (dropped.length) ctx.toast(`Left out, damaged or too old: ${dropped.slice(0, 3).join(', ')}${dropped.length > 3 ? ` and ${dropped.length - 3} more` : ''}`);

  const viewer = () => { const a = k.app(); return a && a.viewer; };
  if (sheetOnly) {
    try {
      const v = viewer();
      v.drawing_sheet = new v.drawing_sheet.constructor(text);
      v.paint();
      v.zoom_to_page();
    } catch (e) {
      console.warn('KiCanvas', e);
      k.dispose();
      throw new Error('This drawing sheet could not be drawn. Source shows the text.');
    }
  }

  // A board is a small thing on a large page: on a phone, a speck. (KiCanvas has
  // its own button for the whole page.)
  function fit() {
    const v = viewer();
    if (!v) return;
    const edge = v.zoom_to_board && v.layers.by_name('Edge.Cuts').bbox;
    if (edge && edge.w > 0 && edge.h > 0) { v.zoom_to_board(); v.draw(); } else v.zoom_to_page();
    fitted = where();
  }
  let fitted = '';
  const where = () => { const v = viewer(), c = v && v.viewport.camera; return c ? [k.page().project_path, c.center.x, c.center.y, c.zoom].join() : ''; };
  // Before the first fit: it puts a row above the drawing.
  ctx.button({ label: 'Fit', title: 'Fit the board or the sheet', onClick: fit });
  fit();
  // Another size (the phone was turned, a panel opened): fit again, unless the
  // view was moved. After KiCanvas's own observer, which sets the new size.
  const resized = new ResizeObserver(() => { if (fitted && fitted === where()) requestAnimationFrame(() => { if (!ctx.signal.aborted && fitted === where()) fit(); }); });
  resized.observe(body);

  // Back to the sheet, the place in it and the layers from before the reload.
  const st = ctx.state;
  if (st) {
    try {
      if (st.page && k.page() && st.page !== k.page().project_path && k.pages().some((p) => p.project_path === st.page)) await k.show(st.page);
      const v = viewer(), cam = v.viewport.camera;
      if (st.view && k.page().project_path === st.page) {
        const net = st.net && v.board.nets.find((n) => n.name === st.net);
        if (net) v.highlight_net(net.number); else if (st.part && !st.net) v.select(st.part);
        for (const l of v.layers.in_order()) if (st.hidden.includes(l.name)) l.visible = false;
        if (cam.flipped !== st.view.flipped && v.flip_view) v.flip_view();
        const all = cam.bbox; // fitted just now
        cam.zoom = st.view.zoom;
        cam.center.set(st.view.x, st.view.y);
        const now = cam.bbox;
        // Nothing of the new version is there any more: show all of it.
        if (st.fitted || now.x > all.x2 || now.x2 < all.x || now.y > all.y2 || now.y2 < all.y) fit(); else v.draw();
      }
    } catch (e) {
      if (e && e.name === 'AbortError') { k.dispose(); throw e; }
      console.warn('KiCad view', e); // the page as it opens, then
    }
  }

  const label = (p) => (sheetOnly ? 'the drawing sheet' : p.type === 'pcb' ? `board ${p.filename}` : `sheet ${p.name && p.name !== p.filename ? `“${p.name}” ` : ''}(${p.filename})`);
  const netOf = (v) => (v.net_shown == null ? null : v.board.nets.find((n) => n.number === v.net_shown));
  function selected(v) {
    const net = netOf(v);
    if (net) return `highlighted: net ${net.name.slice(0, 80)}`;
    const it = v.selected && v.selected.context;
    if (!it) return '';
    if (it.reference) return `selected: ${it.reference}${it.value ? ` ${it.value}` : ''}`;
    const what = it.netname || it.sheetname || it.text;
    return typeof what === 'string' && what ? `selected: ${what.slice(0, 80)}` : '';
  }
  return {
    dispose() { resized.disconnect(); k.dispose(); },
    state() {
      const v = viewer(), p = k.page();
      if (!v || !p) return null;
      const c = v.viewport.camera, it = v.selected && v.selected.context, net = netOf(v);
      return {
        net: net && net.name, part: it && (it.unique_id || it.reference),
        page: p.project_path, view: { x: c.center.x, y: c.center.y, zoom: c.zoom, flipped: !!c.flipped }, fitted: fitted === where(),
        hidden: Array.from(v.layers.in_order()).filter((l) => !l.visible).map((l) => l.name),
      };
    },
    snapshot() {
      const v = viewer();
      // Drawn and copied in one go: a WebGL canvas is empty again afterwards.
      v.on_draw();
      const c = document.createElement('canvas');
      c.width = v.canvas.width; c.height = v.canvas.height;
      c.getContext('2d').drawImage(v.canvas, 0, 0);
      return new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error('No picture'))), 'image/png'));
    },
    context() {
      const v = viewer(), p = k.page();
      if (!v || !p) return '';
      const b = v.viewport.camera.bbox;
      const out = [label(p), `the area x ${one(b.x)} to ${one(b.x2)}, y ${one(b.y)} to ${one(b.y2)} mm`];
      const all = k.pages().length;
      if (all > 1 && p.page) out[0] += `, page ${p.page} of ${all}`;
      const s = selected(v);
      if (s) out.push(s);
      return out.join(', ');
    },
  };
}
