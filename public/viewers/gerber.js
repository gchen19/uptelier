// PCB fabrication files: one Gerber layer or drill file, the whole board made
// of the files next to it, or a zip of them. Any other zip gets its listing.
//
// Parsing: gerber-worker.js (gerber-parse.js, excellon-parse.js, gerber-board.js,
// zip-read.js). Drawing: gerber-render.js.
import { PanZoom } from './panzoom.js';
import { hitTest, INTS, NUMS, I, F } from './pcb-geom.js';
import { boardFiles, snapPoint, MAX_FILE } from './gerber-board.js';
import { BoardRenderer, layerColor, MASKS } from './gerber-render.js';
import { el, createPanel, createCard, uncover, facts, fmtBytes, themeColors } from './pcb-ui.js';

const PARSE_MS = 45000;
const mm = (v) => `${(Math.round(v * 1000) / 1000).toFixed(Math.abs(v) < 1 ? 3 : 2)} mm`;
const mil = (v) => `${(v / 0.0254).toFixed(v < 2.54 ? 1 : 0)} mil`;
const plural = (n, w, many = `${w}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? w : many}`;
const baseName = (n) => n.replace(/^.*\//, '');

// One request, one worker. Rejects when the viewer closes or it takes too long.
function parse(ctx, message, transfer) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./gerber-worker.js', import.meta.url), { type: 'module' });
    let timer = 0;
    const done = (fn, v) => { clearTimeout(timer); w.terminate(); ctx.signal.removeEventListener('abort', stop); fn(v); };
    const stop = () => done(reject, new DOMException('closed', 'AbortError'));
    timer = setTimeout(() => done(reject, new Error('This file takes too long to read here. Use Download.')), PARSE_MS);
    ctx.signal.addEventListener('abort', stop);
    w.onerror = (e) => done(reject, new Error(e.message ? `Could not read this file: ${e.message}` : 'Could not load the reader. Check the connection and try again.'));
    w.onmessage = ({ data }) => {
      if (data.progress) { ctx.status(data.progress); return; }
      if (data.error) { ctx.status(''); done(reject, new Error(data.error)); } else done(resolve, data);
    };
    w.postMessage(message, transfer);
    if (ctx.signal.aborted) stop();
  });
}

function fileList(listing, name, skipped) {
  const files = listing.entries.filter((e) => !e.dir).sort((a, b) => a.name.localeCompare(b.name));
  // Direction overrides and control characters can make a name read as another.
  const plain = (s) => (s.length > 300 ? `${s.slice(0, 200)}…${s.slice(-60)}` : s).replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '\ufffd');
  const why = new Map((skipped || []).map((s) => [s.name, s.why]));
  const shown = files.slice(0, 2000);
  let dir = null;
  const rows = [];
  for (const e of shown) {
    const at = e.name.lastIndexOf('/'), d = at < 0 ? '' : e.name.slice(0, at);
    if (d !== dir) { dir = d; if (d) rows.push(el('div', { class: 'pcb-file dir' }, plain(`${d}/`))); }
    rows.push(el('div', { class: 'pcb-file' },
      el('div', null, plain(e.name.slice(at + 1)), el('small', null, [e.date, e.encrypted ? 'encrypted' : '', why.get(e.name)].filter(Boolean).join(' · '))),
      el('span', null, fmtBytes(e.size))));
  }
  const hidden = listing.files - shown.length;
  return el('div', { class: 'pcb-files', tabindex: '0' },
    el('header', null, el('strong', null, name), el('span', null, files.length ? `${plural(listing.files, 'file')} · ${listing.more && listing.bytes ? 'at least ' : ''}${fmtBytes(listing.bytes)} unpacked` : 'This zip is empty')),
    rows, hidden > 0 ? el('div', { class: 'pcb-file' }, `and ${plural(hidden, 'more file')}`) : null);
}

export async function mount(body, ctx) {
  await ctx.css('pcb.css');
  const saved = ctx.state || {};
  const zip = ctx.ext === 'zip';
  if (ctx.size > MAX_FILE * (zip ? 2 : 1)) throw new Error('Too large to preview. Use Download.');
  const own = await ctx.bytes();

  // The rest of the board, if this is one layer of it.
  let mates = [];
  if (!zip) {
    try { mates = boardFiles(ctx.name, await ctx.siblings()).filter((f) => f.name !== ctx.name && f.size < MAX_FILE); } catch (_) { /* single layer then */ }
    if (mates.length && !boardFiles(ctx.name, [{ name: ctx.name }]).length) mates = []; // our own name says it isn't a layer
  }

  async function readOne() {
    const copy = own.slice(0); // the host keeps the original for a re-read
    return zip ? parse(ctx, { zip: copy, board: saved.boardName }, [copy]) : parse(ctx, { files: [{ name: ctx.name, bytes: copy }] }, [copy]);
  }
  async function readBoard() {
    const files = [{ name: ctx.name, bytes: own.slice(0) }];
    const queue = mates.slice();
    const missing = [];
    let budget = 200e6, n = 0;
    const next = async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        ctx.status(`Fetching layer ${++n} of ${mates.length}`);
        const b = budget > 0 ? await ctx.sibling(f.name) : null;
        if (ctx.signal.aborted) throw new DOMException('closed', 'AbortError');
        if (b) { budget -= b.byteLength; files.push({ name: f.name, bytes: b }); } else missing.push({ name: f.name, why: budget > 0 ? 'could not be loaded' : 'left out: too much to load at once' });
      }
    };
    await Promise.all([next(), next(), next(), next()]);
    files.sort((a, b) => a.name.localeCompare(b.name));
    const r = await parse(ctx, { files }, files.map((f) => f.bytes));
    r.board.skipped.push(...missing);
    return r;
  }

  let whole = !!saved.whole && mates.length > 0;
  let data = whole ? await readBoard() : await readOne();

  if (!data.board) { // a zip of something else
    ctx.status('');
    const list = fileList(data.listing, ctx.name, data.skipped);
    body.append(list);
    if (saved.scroll) list.scrollTop = saved.scroll;
    return {
      dispose() { list.remove(); },
      state: () => ({ scroll: list.scrollTop }),
      context: () => `a zip archive with ${data.listing.count} entries`,
    };
  }

  const colors = themeColors(body);
  const stage = el('div', { class: 'pcb-stage' });
  body.append(stage);
  let board, view, pz, sharp = 0, wantSharp = false;
  let mode = saved.mode, side = saved.side, mask = MASKS[saved.mask] ? saved.mask : 'green';
  let visible = new Set(), sel = null, measuring = false, ends = [], files = null;
  let boards = data.boards || [], boardName = data.boardName || '';

  // ---- The picture -----------------------------------------------------
  const flipped = () => side === 'bottom';
  const swap = (x) => (flipped() ? view.mirrorAt - x : x);
  const look = () => ({ mode, side, mask, visible, key: `${mode}|${side}|${mask}|${mode === 'board' ? '' : [...visible].join('|')}` });

  function draw(g, v) {
    const L = look();
    const force = wantSharp;
    wantSharp = false;
    const due = view.draw(g, v, L, { sharp: force });
    clearTimeout(sharp);
    if (due) sharp = setTimeout(() => { wantSharp = true; pz.render(); }, 110);
    else if (pz && pz.fitted && (!view.overview || view.overview.key !== L.key)) view.keepOverview();
    if (sel) {
      g.setTransform(1, 0, 0, 1, 0, 0);
      // The finished board goes dark in either theme, or gold on it would not
      // show; layers fade into the page.
      const real = mode === 'board';
      g.globalAlpha = real ? 0.68 : 0.6;
      g.globalCompositeOperation = real ? 'source-atop' : 'source-over';
      g.fillStyle = real ? '#0b0f0d' : colors.bg;
      g.fillRect(0, 0, g.canvas.width, g.canvas.height);
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
      view.highlight(g, v, L, sel.net, (l) => (real ? '#f0b63c' : layerColor(l.role, ctx.dark)), 1.4 * v.dpr);
      // A whole pour in the marker colour would hide the board: it keeps its own.
      view.highlight(g, v, L, sel.one, (l) => (sel.area ? (real ? '#f0b63c' : layerColor(l.role, ctx.dark)) : ctx.dark || real ? '#fff6d8' : '#14181d'), 2 * v.dpr);
    }
    g.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
    if (!board.layers.some((l) => l.count)) {
      g.fillStyle = colors.dim; g.font = `15px ${colors.font}`; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(board.layers.every((l) => l.kind === 'drill') ? 'No holes in this file' : 'Nothing on this layer', v.width / 2, v.height / 2);
      return;
    }
    if (ends.length) drawMeasure(g, v);
    drawScale(g, v);
  }
  function drawMeasure(g, v) {
    const pts = ends.map(([x, y]) => v.toScreen(swap(x), y));
    g.lineCap = 'round';
    for (const [w, c] of [[5, ctx.dark ? 'rgba(0,0,0,.6)' : 'rgba(255,255,255,.8)'], [2, colors.accent]]) {
      g.lineWidth = w; g.strokeStyle = c;
      g.beginPath();
      for (const [x, y] of pts) { g.moveTo(x - 9, y); g.lineTo(x + 9, y); g.moveTo(x, y - 9); g.lineTo(x, y + 9); }
      if (pts.length === 2) { g.moveTo(...pts[0]); g.lineTo(...pts[1]); }
      g.stroke();
    }
    if (pts.length !== 2) return;
    const text = mm(Math.hypot(ends[0][0] - ends[1][0], ends[0][1] - ends[1][1]));
    g.font = `600 14px ${colors.font}`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    const w = g.measureText(text).width + 18;
    const x = Math.max(w / 2 + 4, Math.min(v.width - w / 2 - 4, (pts[0][0] + pts[1][0]) / 2)), y = Math.max(16, Math.min(v.height - 16, (pts[0][1] + pts[1][1]) / 2));
    g.fillStyle = colors.surface; g.strokeStyle = colors.border; g.lineWidth = 1;
    g.beginPath(); g.roundRect(x - w / 2, y - 13, w, 26, 13); g.fill(); g.stroke();
    g.fillStyle = colors.text; g.fillText(text, x, y + 0.5);
  }
  function drawScale(g, v) {
    // The longest round number of millimetres that fits a fifth of the width.
    const max = Math.min(140, v.width / 4) / v.scale;
    const p = 10 ** Math.floor(Math.log10(max));
    const len = [5, 2, 1].map((k) => k * p).find((k) => k <= max) || p;
    const w = len * v.scale, x = 14, y = 16;
    g.globalAlpha = 0.86; g.fillStyle = colors.bg;
    g.beginPath(); g.roundRect(x - 7, y - 10, Math.max(w, 44) + 14, 32, 7); g.fill();
    g.globalAlpha = 1;
    g.strokeStyle = colors.dim; g.lineWidth = 1.5; g.lineCap = 'butt';
    g.beginPath(); g.moveTo(x, y - 4); g.lineTo(x, y); g.lineTo(x + w, y); g.lineTo(x + w, y - 4); g.stroke();
    g.fillStyle = colors.dim; g.font = `11px ${colors.font}`; g.textAlign = 'left'; g.textBaseline = 'top';
    g.fillText(len >= 1 ? `${len} mm` : `${+(len * 1000).toPrecision(1)} µm`, x, y + 4);
  }

  // ---- Looking things up -----------------------------------------------
  const onScreen = () => (mode === 'board' ? board.layers.filter((l) => l.role.side === side || l.role.type === 'drill') : board.layers.filter((l) => visible.has(l.file)));
  // X2 function names, in words.
  const KINDS = { ComponentPad: 'through-hole pad', SMDPad: 'surface-mount pad', ViaPad: 'via', BGAPad: 'BGA pad', ConnectorPad: 'edge connector pad', HeatsinkPad: 'heatsink pad', WasherPad: 'washer pad', TestPad: 'test pad', FiducialPad: 'fiducial', CastellatedPad: 'castellated pad', EtchedComponent: 'etched component', AntiPad: 'anti-pad', NonConductor: 'not a conductor', Conductor: '', Profile: '' };
  const kind = (fn) => { const k = fn.split(',')[0]; return Object.hasOwn(KINDS, k) ? KINDS[k] : fn; };
  function what(l, k) {
    const p = k * INTS, f = l.ints[p + I.FLAGS], fn = l.strings[l.ints[p + I.FN]], ref = l.strings[l.ints[p + I.REF]];
    const copper = l.role.type === 'copper';
    if (l.kind === 'drill') return f & F.STROKE ? 'Slot' : 'Hole';
    if (ref) return ref;
    if (/^ViaPad/.test(fn)) return 'Via';
    if (f & F.FLASH) return l.role.type === 'mask' ? 'Mask opening' : l.role.type === 'paste' ? 'Paste opening' : l.role.type === 'drill' ? 'Hole' : 'Pad';
    if (f & F.STROKE) return copper ? 'Track' : l.role.type === 'outline' ? 'Board edge' : 'Line';
    return copper ? 'Copper area' : 'Filled area';
  }
  function tap([wx, wy]) {
    const x = swap(wx);
    if (measuring) measureTap(x, wy); else pick(x, wy);
  }
  function pick(x, y) {
    const slop = 9 / pz.scale;
    const layers = onScreen();
    // Copper first, and the side that faces the viewer before the far one.
    const near = (l) => (l.role.side === side ? 0 : l.role.side === 'inner' ? 1 : 2) + (l.role.type === 'copper' ? 0 : l.role.type === 'drill' ? 5 : 10);
    const order = layers.slice().sort((a, b) => near(a) - near(b));
    let hit = null;
    for (const exact of [0, slop]) {
      for (const l of order) {
        const k = hitTest(l, x, y, exact);
        if (k < 0) continue;
        const area = !(l.ints[k * INTS + I.FLAGS] & (F.FLASH | F.STROKE));
        // A pour or a silkscreen box is under everything: keep looking for something smaller.
        if (!hit || (hit.area && !area)) hit = { l, k, area };
        if (!area) break;
      }
      if (hit) break;
    }
    if (!hit) { select(null); return; }
    select(hit, x, y);
  }
  function select(hit, x, y) {
    if (!hit) { sel = null; card.hide(); pz.render(); return; }
    const { l, k } = hit, p = k * INTS, q = k * NUMS, f = l.ints[p + I.FLAGS];
    const s = (i) => l.strings[l.ints[p + i]];
    // KiCad writes N/C for a pad that is connected to nothing; that is not a net.
    const none = s(I.NET) === 'N/C', net = none ? '' : s(I.NET);
    const holes = board.layers.filter((d) => d.role.type === 'drill' && d !== l).map((d) => ({ d, k: hitTest(d, x, y, 0) })).filter((h) => h.k >= 0);
    const cx = (l.nums[q] + l.nums[q + 2]) / 2, cy = (l.nums[q + 1] + l.nums[q + 3]) / 2;
    sel = {
      title: what(l, k), net: [], name: net, at: [x, y], area: hit.area,
      one: view.pickPaths((lay, i) => i === k, [l]),
    };
    if (net) {
      const ids = new Map(board.layers.map((lay) => [lay, lay.strings.indexOf(net)]));
      sel.net = view.pickPaths((lay, i) => ids.get(lay) > 0 && lay.ints[i * INTS + I.NET] === ids.get(lay), onScreen().filter((lay) => lay.role.type === 'copper'));
    }
    const flash = f & F.FLASH;
    card.show(sel.title, l.label, facts([
      ['Net', none ? 'not connected' : net],
      ['Shape', flash || l.kind === 'drill' ? s(I.AP).replace(/^T\d+ · /, 'Ø ') : f & F.STROKE ? `${mm(l.nums[q + 4])} wide (${mil(l.nums[q + 4])})` : `${mm(l.nums[q + 2] - l.nums[q])} × ${mm(l.nums[q + 3] - l.nums[q + 1])}`],
      ['Kind', kind(s(I.FN))],
      ['Hole', holes.map((h) => `${h.d.strings[h.d.ints[h.k * INTS + I.AP]].replace(/^T\d+ · /, 'Ø ')}${h.d.role.plated === false ? ', not plated' : ''}`).join('; ')],
      ['Position', flash ? `X ${mm(cx)}, Y ${mm(cy)}` : `X ${mm(x)}, Y ${mm(y)}`],
      ['File', board.layers.length > 1 ? baseName(l.file) : ''],
    ]));
    clearOf(x, y);
    pz.render();
  }
  function clearOf(x, y) { const [px, py] = pz.toScreen(swap(x), y); uncover(pz, stage, card, [px - 24, py - 24, px + 24, py + 24]); }
  function measureTap(x, y) {
    const p = snapPoint(onScreen(), x, y, 14 / pz.scale) || [x, y];
    if (ends.length === 2) ends = [];
    ends.push(p);
    showEnds();
    clearOf(...p);
    pz.render();
  }
  function showEnds() {
    if (ends.length === 1) {
      const [x, y] = ends[0];
      card.show('Measure', `from X ${mm(x)}, Y ${mm(y)}`, el('p', { class: 'pcb-note' }, 'Tap the second point. Taps snap to pads, holes and line ends.'));
      return;
    }
    const [a, b] = ends, dx = Math.abs(b[0] - a[0]), dy = Math.abs(b[1] - a[1]), d = Math.hypot(dx, dy);
    card.show(mm(d), mil(d), facts([['Across', `${mm(dx)} (${mil(dx)})`], ['Up', `${mm(dy)} (${mil(dy)})`], ['From', `X ${mm(a[0])}, Y ${mm(a[1])}`], ['To', `X ${mm(b[0])}, Y ${mm(b[1])}`]]));
  }

  // ---- Controls --------------------------------------------------------
  const press = (b, on) => b && b.setAttribute('aria-pressed', String(!!on));
  const btn = {};
  if (mates.length) {
    btn.whole = ctx.button({ label: whole ? 'This layer only' : `Whole board (${mates.length + 1} files)`, title: whole ? 'Show only the opened layer' : 'Show every layer in this folder as one board', icon: 'circuit', onClick: () => toggleWhole() });
  }
  btn.real = ctx.button({ label: 'Finished look', title: 'Show the board the way it will be made', icon: 'image', pressed: false, onClick: () => { mode = mode === 'board' ? 'layers' : 'board'; look2(); } });
  btn.side = ctx.button({ label: 'Top side', title: 'Turn the board over', onClick: () => { side = flipped() ? 'top' : 'bottom'; look2(true); } });
  btn.list = ctx.button({ label: 'Layers', title: 'Layers, holes and warnings', icon: 'layers', pressed: false, onClick: () => panel.toggle() });
  btn.measure = ctx.button({ label: 'Measure', title: 'Measure between two points', icon: 'ruler', pressed: false, onClick: () => setMeasure(!measuring) });
  ctx.button({ label: 'Fit', title: 'Fit the board to the screen', onClick: () => pz.fit() });
  if (data.listing) btn.files = ctx.button({ label: 'Files', title: 'What is in this zip', icon: 'folder', pressed: false, onClick: () => showFiles(!files) });

  const panel = createPanel(body, 'Layers', (on) => press(btn.list, on));
  const card = createCard(body, () => { if (measuring) setMeasure(false); else select(null); });

  function setMeasure(on) {
    measuring = on; ends = []; sel = null;
    press(btn.measure, on);
    if (on) { showFiles(false); card.show('Measure', 'Tap two points', el('p', { class: 'pcb-note' }, 'Taps snap to pads, holes and line ends.')); } else card.hide();
    pz.render();
  }
  function showFiles(on) {
    if (files) { files.remove(); files = null; }
    if (on && data.listing) { files = fileList(data.listing, ctx.name, board.skipped); body.append(files); }
    press(btn.files, on);
  }
  // The look changed: redraw everything that shows it.
  function look2(turned) {
    if (turned && pz && !pz.fitted) {
      // Keep the same spot of the board in the middle when it turns over.
      const s = pz.state();
      pz.restore({ ...s, x: view.mirrorAt - s.x });
    }
    if (sel) { sel = null; card.hide(); }
    btn.real.style.display = board.isBoard ? '' : 'none';
    press(btn.real, mode === 'board');
    btn.side.lastChild.textContent = flipped() ? 'Bottom side' : 'Top side';
    fillPanel();
    wantSharp = true;
    if (pz) pz.render();
  }
  function fillPanel() {
    const real = mode === 'board';
    const only = (test) => () => { mode = 'layers'; visible = new Set(board.layers.filter(test).map((l) => l.file)); look2(); };
    const base = (l) => /^(outline|drill)$/.test(l.role.type);
    const scroll = panel.content.scrollTop;
    panel.content.replaceChildren(...[
      boards.length > 1 && el('div', { class: 'pcb-sec' }, el('h3', null, 'Boards in this zip')),
      boards.length > 1 && el('div', { class: 'pcb-chips', style: 'padding-top:0' }, boards.map((n) => el('button', { type: 'button', class: 'pcb-chip', 'aria-pressed': String(n === boardName), onClick: () => openBoard(n) }, n))),
      board.isBoard && real && el('div', { class: 'pcb-sec' }, el('h3', null, 'Solder mask colour'), el('div', { class: 'pcb-swatches' }, Object.entries(MASKS).map(([k, m]) => el('button', { type: 'button', class: 'pcb-swatch', title: m.name, 'aria-label': m.name, 'aria-pressed': String(k === mask), onClick: () => { mask = k; look2(); } }, el('i', { style: `background:${m.chip}` }))))),
      board.layers.length > 3 && el('div', { class: 'pcb-chips' },
        el('button', { type: 'button', class: 'pcb-chip', onClick: only(() => true) }, 'All'),
        el('button', { type: 'button', class: 'pcb-chip', onClick: () => { side = 'top'; only((l) => base(l) || l.role.side === 'top')(); } }, 'Top'),
        el('button', { type: 'button', class: 'pcb-chip', onClick: () => { side = 'bottom'; only((l) => base(l) || l.role.side === 'bottom')(); } }, 'Bottom'),
        el('button', { type: 'button', class: 'pcb-chip', onClick: only((l) => base(l) || l.role.type === 'copper') }, 'Copper'),
        el('button', { type: 'button', class: 'pcb-chip', onClick: only((l) => l.role.type === 'outline') }, 'None')),
      el('div', { style: 'padding:6px 0' }, board.layers.map((l) => {
        const on = !real && visible.has(l.file);
        return el('button', {
          type: 'button', class: 'pcb-layer', 'aria-pressed': String(on), style: `--c:${layerColor(l.role, ctx.dark)}`,
          onClick: () => {
            // From the finished look, the first tap shows just that layer on the board's edge.
            if (real) { only((o) => o === l || o.role.type === 'outline')(); return; }
            if (on) visible.delete(l.file); else visible.add(l.file);
            look2();
          },
        }, el('i'), el('span', { class: 'pcb-layer-name' }, l.label, board.layers.length > 1 && el('small', null, baseName(l.file))),
        el('em', null, l.count ? l.count.toLocaleString('en-US') : 'empty'));
      })),
      board.drills.length > 0 && el('div', { class: 'pcb-sec' }, el('h3', null, `${plural(board.holes, 'hole')}${board.slots ? `, ${plural(board.slots, 'slot')}` : ''}`),
        el('table', { class: 'pcb-table' }, el('tr', null, el('th', null, 'Diameter'), el('th', null, 'Plating'), el('th', { class: 'n' }, 'Count')),
          board.drills.slice(0, 200).map((d) => el('tr', null, el('td', null, d.d ? mm(d.d) : 'not given'), el('td', null, d.plated === true ? 'plated' : d.plated === false ? 'none' : '–'), el('td', { class: 'n' }, `${d.holes || ''}${d.holes && d.slots ? ' + ' : ''}${d.slots ? plural(d.slots, 'slot') : ''}`))))),
      notes(),
    ].filter(Boolean));
    panel.content.scrollTop = scroll;
  }
  function notes() {
    const lines = [];
    if (board.guessed && board.isBoard) lines.push('No closed board outline was found, so the edge is the box around the copper.');
    for (const l of board.layers) for (const w of l.warnings) lines.push(board.layers.length > 1 ? `${l.label}: ${w}` : w);
    if (!zip) for (const s of board.skipped) lines.push(`${s.name}: ${s.why}`);
    return lines.length ? el('div', { class: 'pcb-sec' }, el('h3', null, 'Notes'), lines.slice(0, 40).map((t) => el('p', { class: 'pcb-note' }, t))) : null;
  }
  function describe() {
    const [w, h] = board.size;
    const cut = board.layers.some((l) => l.truncated);
    if (!board.isBoard) {
      const l = board.layers[0];
      return [l.label, l.bounds ? `${mm(l.bounds[2] - l.bounds[0])} × ${mm(l.bounds[3] - l.bounds[1])}` : 'empty layer', l.kind === 'drill' ? holesText() : plural(l.count, 'shape'), flipped() ? 'seen from below' : '', cut ? 'incomplete, see Layers' : ''].filter(Boolean).join(' · ');
    }
    return [`${mm(w)} × ${mm(h)}`, `${plural(board.copper, 'copper layer')}`, holesText(), cut ? 'incomplete, see Layers' : ''].filter(Boolean).join(' · ');
  }
  const holesText = () => [board.holes && plural(board.holes, 'hole'), board.slots && plural(board.slots, 'slot')].filter(Boolean).join(', ');

  // ---- Showing a result ------------------------------------------------
  function show(result, keep) {
    data = result;
    const old = view;
    board = result.board;
    view = new BoardRenderer(board, colors, ctx.dark);
    if (old) old.dispose();
    sel = null; ends = [];
    if (!keep) {
      mode = board.isBoard ? 'board' : 'layers';
      const l = board.layers[0];
      // A bottom layer on its own reads mirrored; look at it from its own side.
      // The same goes for a one-sided board.
      const has = (d) => board.layers.some((o) => o.role.type === 'copper' && o.role.side === d);
      side = (board.isBoard ? has('bottom') && !has('top') : l.role.side === 'bottom') ? 'bottom' : 'top';
    } else if (!board.isBoard) mode = 'layers';
    const files2 = new Set(board.layers.map((l) => l.file));
    visible = new Set(keep && keep.visible ? keep.visible.filter((f) => files2.has(f)) : []);
    if (!visible.size) visible = new Set(board.layers.filter((l) => !board.isBoard || /^(outline|drill)$/.test(l.role.type) || (l.role.type === 'copper' && (l.role.side !== 'inner' || board.copper < 3))).map((l) => l.file));
    const box = board.isBoard ? board.box : board.bounds || board.box;
    const b = box || [0, 0, 10, 10];
    if (!pz) pz = new PanZoom(stage, { draw, bounds: b, background: null, onTap: tap, maxZoom: 2000 }); else pz.setBounds(b);
    pz.canvas.setAttribute('aria-label', `${ctx.name}: ${describe()}`);
    look2();
    ctx.status(describe());
  }
  async function busy(fn) {
    const text = describe();
    try { show(await fn()); } catch (e) {
      if (e.name === 'AbortError') return;
      ctx.status(text);
      ctx.toast(e.message);
    }
  }
  let loading = false;
  async function toggleWhole() {
    if (loading) return;
    loading = true;
    const next = !whole;
    btn.whole.disabled = true;
    await busy(async () => { const r = await (next ? readBoard() : readOne()); whole = next; return r; });
    btn.whole.disabled = false;
    btn.whole.lastChild.textContent = whole ? 'This layer only' : `Whole board (${mates.length + 1} files)`;
    loading = false;
  }
  function openBoard(n) {
    if (loading || n === boardName) return;
    loading = true;
    const copy = own.slice(0);
    busy(async () => { const r = await parse(ctx, { zip: copy, board: n }, [copy]); boardName = n; return r; }).then(() => { loading = false; });
  }

  show(data, saved.mode ? saved : null);
  if (saved.panel) panel.open();
  // What was open before the file changed: look it up again, in the new file.
  if (saved.measuring) {
    setMeasure(true);
    if (saved.ends && saved.ends.length) { ends = saved.ends; showEnds(); }
  } else if (saved.sel) pick(...saved.sel);
  if (saved.pz) pz.restore(saved.pz); else if (saved.sel) pz.fit();

  return {
    dispose() { clearTimeout(sharp); if (pz) pz.dispose(); if (view) view.dispose(); body.classList.remove('pcb-has-panel'); },
    state: () => ({ pz: pz.state(), mode, side, mask, visible: [...visible], whole, boardName, panel: panel.isOpen, sel: sel && sel.at, measuring, ends }),
    // The canvas is see-through outside the board; a picture needs its paper.
    snapshot: () => {
      wantSharp = true;
      pz.paint();
      const c = document.createElement('canvas');
      c.width = pz.canvas.width; c.height = pz.canvas.height;
      const g = c.getContext('2d');
      g.fillStyle = colors.bg;
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(pz.canvas, 0, 0);
      return new Promise((resolve, reject) => c.toBlob((b) => { c.width = c.height = 0; if (b) resolve(b); else reject(new Error('No picture')); }, 'image/png'));
    },
    context: () => {
      const [x, y] = pz.toWorld(pz.w / 2, pz.h / 2);
      const parts = [board.isBoard ? `the board (${describe()})` : describe(),
        mode === 'board' ? 'drawn as the finished board' : board.isBoard ? `layers on: ${board.layers.filter((l) => visible.has(l.file)).map((l) => l.label).join(', ')}` : '',
        `${side} side up`];
      if (!pz.fitted) parts.push(`zoomed in around X ${mm(swap(x))}, Y ${mm(y)}`);
      if (sel) parts.push(`selected: ${sel.title}${sel.name ? ` on net ${sel.name}` : ''}`);
      if (ends.length === 2) parts.push(`measured ${mm(Math.hypot(ends[0][0] - ends[1][0], ends[0][1] - ends[1][1]))} from (${ends[0].map((v) => v.toFixed(3))}) to (${ends[1].map((v) => v.toFixed(3))})`);
      return parts.filter(Boolean).join('; ');
    },
  };
}
