// CSV, TSV and Excel files as a table: a virtual grid over data that lives in a
// worker, with sorting, filters, column statistics and a quick chart.
import { el, ico, findBar, panel, pinchZoom } from './doc-ui.js';
import { domSnapshot } from './dom-tools.js';
import { colName } from './table-core.js';
import { QuickChart, MAX_SERIES, fmtNum, fmtTime } from './table-chart.js';

const CHUNK = 120;         // rows asked for at a time
const MAX_SCROLL = 8e6;    // px; browsers stop around 16-33 million

export async function mount(body, ctx) {
  if (ctx.size > 200 * 1024 * 1024) throw new Error('This table is too large for this device (over 200 MB). Use Download.');
  const [bytes] = await Promise.all([ctx.bytes(), ctx.css('doc-ui.css'), ctx.css('table.css')]);
  let st = ctx.state || {};
  const worker = new Worker(new URL('./table-worker.js', import.meta.url), { type: 'module' });
  const jobs = new Map();
  let seq = 0, dead = false;
  worker.onmessage = ({ data }) => { const j = jobs.get(data.id); jobs.delete(data.id); if (j) { if (data.err !== undefined) j[1](new Error(data.err)); else j[0](data.ok); } };
  worker.onerror = (e) => { e.preventDefault(); for (const j of jobs.values()) j[1](new Error('The table could not be read (out of memory?)')); jobs.clear(); };
  const ask = (op, arg, move) => new Promise((res, rej) => { if (dead) return; const id = ++seq; jobs.set(id, [res, rej]); worker.postMessage({ id, op, arg }, move || []); });
  const stop = () => { dead = true; worker.terminate(); jobs.clear(); };
  ctx.signal.addEventListener('abort', stop, { once: true });

  let book, info;
  try {
    ctx.status('Reading the table');
    const buf = bytes.slice(0); // the worker takes it over; Ask and reload keep the original
    book = await ask('open', { buf, kind: ctx.ext === 'xlsx' ? 'xlsx' : ctx.ext === 'tsv' ? 'tsv' : 'csv' }, [buf]);
  } catch (e) { stop(); throw e; }
  // By name: a script that adds a sheet in front must not switch the one being read
  if (book.sheets && st.sheet !== undefined) {
    const same = book.sheets.findIndex((s) => s.name === st.sheetName);
    st = same < 0 ? { zoom: st.zoom } : { ...st, sheet: same };
  }
  let sheet = book.sheets ? (st.sheet !== undefined ? st.sheet : book.active) : 0;
  if (book.sheets && !book.sheets.length) { stop(); throw new Error('This workbook has no sheets'); }

  // --- Frame -------------------------------------------------------------------
  const root = el('div', `du-root tb-root${ctx.dark ? '' : ' tb-light'}`), stage = el('div', 'du-stage'), scroll = el('div', 'du-scroll tb-scroll');
  const size = el('div', 'tb-size'), head = el('div', 'tb-head'), hpin = el('div', 'tb-hpin'), pin = el('div', 'tb-pin'), cells = el('div', 'tb-cells');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'grid');
  scroll.setAttribute('aria-label', ctx.name);
  head.append(hpin); size.append(head, pin, cells); scroll.append(size); stage.append(scroll);
  const bar = el('div', 'tb-bar'), barText = el('div'), barCopy = el('button', 'du-icon'), barX = el('button', 'du-icon');
  bar.hidden = true;
  for (const [b, i, l] of [[barCopy, 'copy', 'Copy value'], [barX, 'close', 'Clear selection']]) { b.type = 'button'; b.append(ico(i)); b.setAttribute('aria-label', l); }
  bar.append(barText, barCopy, barX);
  root.append(stage, bar);
  body.append(root);

  let zoom = st.zoom || 1, RH = 34, HH = 40, NW = 40; // row height, header height, number column
  let X = [], cols = [], pinned = 0, W = 0, n = 0, k = 1; // column edges; visible columns; k: rows per scrolled row
  let chunks = new Map(), top = [], view = { sort: null, filters: [] }, sel = null, hits = new Set(), epoch = 0;
  let ownHeader = null; // set when the user corrects what was guessed
  const coarse = matchMedia('(pointer: coarse)').matches;

  const rowsAbove = () => (view.sort || view.filters.length ? 0 : top.length); // a workbook's own title and header rows
  const typeOf = (c) => info.types[c];
  const title = (c) => info.names[c] || (info.kind === 'xlsx' ? `Column ${colName(c)}` : `Column ${c + 1}`);

  function measure() {
    RH = Math.round((coarse ? 34 : 28) * zoom); HH = Math.round((info.kind === 'xlsx' && info.header >= 0 ? 46 : 38) * zoom);
    const fz = 13.5 * zoom;
    root.style.setProperty('--rh', `${RH}px`); root.style.setProperty('--fz', `${fz}px`);
    const total = info.first + info.total;
    NW = Math.round((String(total).length * 7.2 + 14) * zoom);
    const ch = fz * 0.63, max = Math.min(320 * zoom, Math.max(150, scroll.clientWidth * 0.62));
    const hidden = new Set(info.hiddenCols);
    cols = []; X = [NW];
    for (let c = 0; c < info.cols; c++) {
      if (hidden.has(c)) continue;
      const own = info.widths[c];
      const want = own ? own * 7 * zoom + 10 : Math.max(info.lens[c] * ch, Math.min(24, info.names[c].length) * ch * 1.08 + 8) + 20;
      cols.push(c);
      X.push(X[X.length - 1] + Math.round(Math.max(46 * zoom, Math.min(max, want))));
    }
    W = X[X.length - 1];
    // The first column stays put unless that would leave no room for the others.
    pinned = cols.length > 1 && X[1] < scroll.clientWidth * 0.55 ? 1 : 0;
    resize();
  }
  function resize() {
    n = rowsAbove() + info.rows;
    const h = n * RH, max = MAX_SCROLL;
    k = h > max ? (h - scroll.clientHeight) / (max - scroll.clientHeight) : 1;
    size.style.width = `${W}px`; size.style.height = `${Math.min(h, max) + HH}px`;
    head.style.width = `${W}px`; head.style.height = `${HH}px`;
    pin.style.width = hpin.style.width = `${X[pinned]}px`;
  }
  const shift = () => (k === 1 ? 0 : scroll.scrollTop * (1 - k)); // add to row * RH to get its place in the scroller
  const firstRow = () => Math.floor((scroll.scrollTop * k) / RH);

  // --- Drawing -----------------------------------------------------------------
  let raf = 0;
  const draw = () => { if (!raf && !dead) raf = requestAnimationFrame(() => { raf = 0; render(); }); };
  function rowData(i) {
    const above = rowsAbove();
    if (i < above) return top[i];
    const q = i - above, key = Math.floor(q / CHUNK), c = chunks.get(key);
    if (Array.isArray(c)) return c[q % CHUNK];
    if (!c) load(key);
    return null;
  }
  async function load(key) {
    const my = epoch, p = ask('rows', { a: key * CHUNK, b: (key + 1) * CHUNK });
    chunks.set(key, p);
    try { const r = await p; if (my !== epoch) return; chunks.set(key, r); draw(); } catch (e) { if (my === epoch) ctx.toast(e.message); }
    if (chunks.size > 80) for (const q of chunks.keys()) { if (Math.abs(q - key) > 20) chunks.delete(q); if (chunks.size <= 60) break; }
  }
  const lum = (h) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255); return 0.299 * r + 0.587 * g + 0.114 * b; };
  function cell(d, i, ci, x, w, y) {
    const c = cols[ci], t = d ? d.t[c] || '' : '', e = el('div', 'tb-c', t.includes('\n') ? t.replace(/\s*\n\s*/g, ' ⏎ ') : t);
    if (typeOf(c) !== 'text' && !(d && d.r < info.first)) e.classList.add('tb-num');
    e.style.left = `${x}px`; e.style.top = `${y}px`; e.style.width = `${w}px`;
    const l = d && d.looks && d.looks[c];
    if (l) {
      if (l.b) e.style.fontWeight = '650';
      if (l.i) e.style.fontStyle = 'italic';
      if (l.a) e.style.textAlign = l.a;
      if (l.bg) { e.style.backgroundColor = l.bg; e.style.color = l.c && Math.abs(lum(l.c) - lum(l.bg)) > 0.35 ? l.c : lum(l.bg) > 0.55 ? '#111' : '#fff'; } else if (l.c && Math.abs(lum(l.c) - (ctx.dark ? 0.07 : 0.96)) > 0.4) e.style.color = l.c;
    }
    if (/^#(REF!|DIV\/0!|N\/A|NAME\?|VALUE!|NUM!|NULL!)$/.test(t)) e.classList.add('tb-err');
    if (sel && sel.i === i && sel.c === c) e.classList.add('tb-sel');
    if (hits.size && hits.has(i * 16384 + c)) e.classList.add('tb-hit');
    e._at = [i, c];
    return e;
  }
  function render() {
    if (dead || !info) return;
    const vh = scroll.clientHeight, vw = scroll.clientWidth, sl = scroll.scrollLeft;
    const a = Math.max(0, firstRow() - 12), b = Math.min(n, firstRow() + Math.ceil(vh / RH) + 14);
    let ca = pinned, cb = cols.length;
    while (ca < cb - 1 && X[ca + 1] < sl + X[pinned] - 120) ca++;
    let ce = ca; while (ce < cb && X[ce] < sl + vw + 160) ce++;
    const off = shift() + HH, inCells = document.createDocumentFragment(), inPin = document.createDocumentFragment();
    const plain = !view.sort && !view.filters.length;
    const covered = new Set();
    // Merged cells that touch the screen (they only make sense in file order)
    if (plain && info.merges.length) {
      let drawn = 0;
      for (const [r0, c0, r1, c1] of info.merges) {
        const ia = r0 - (top.length ? 0 : info.first), ib = r1 - (top.length ? 0 : info.first);
        // A real sheet has a few dozen on screen; a made-up one has thousands of
        // full-width ones on top of each other.
        if (ib < a || ia >= b || ib < 0 || ++drawn > 1500) continue;
        for (let r = Math.max(a, ia); r <= Math.min(b, ib); r++) for (let ci = 0; ci < ce; ci = ci === pinned - 1 ? Math.max(ca, pinned) : ci + 1) if (cols[ci] >= c0 && cols[ci] <= c1) covered.add(r * 16384 + cols[ci]);
        const x0 = cols.findIndex((c) => c >= c0); let x1 = x0; while (x1 + 1 < cols.length && cols[x1 + 1] <= c1) x1++;
        if (x0 < 0 || cols[x0] > c1 || ia < 0) continue;
        const e = cell(rowData(ia), ia, x0, x0 < pinned ? X[x0] : X[x0], X[x1 + 1] - X[x0], ia * RH + (x0 < pinned ? off - HH : off));
        e.classList.add('tb-over');
        e.style.height = `${(ib - ia + 1) * RH}px`;
        if (ib > ia) e.style.lineHeight = `${(ib - ia + 1) * RH - 1}px`;
        (x0 < pinned ? inPin : inCells).append(e);
      }
    }
    for (let i = a; i < b; i++) {
      const d = rowData(i), y = i * RH + off;
      const num = el('div', 'tb-n', d ? String(d.r + 1) : '');
      num.style.top = `${y - HH}px`; num.style.width = `${NW}px`;
      if (!pinned) num.classList.add('tb-last');
      inPin.append(num);
      const put = (ci, into, dy) => {
        const c = cols[ci];
        if (covered.has(i * 16384 + c)) return;
        const e = cell(d, i, ci, X[ci], X[ci + 1] - X[ci], y - dy);
        if (ci === pinned - 1) e.classList.add('tb-last');
        // Like Excel: a title runs on over the empty cells to its right.
        if (d && d.r < info.first && d.t[c] && !e.style.textAlign) { let q = ci + 1; while (q < cols.length && !d.t[cols[q]] && q < ci + 12) q++; if (q > ci + 1 && d.t[c].length * 7.5 * zoom > X[ci + 1] - X[ci] - 16) { e.style.width = `${X[q] - X[ci]}px`; e.classList.add('tb-over'); e.classList.remove('tb-last'); } }
        into.append(e);
      };
      for (let ci = 0; ci < pinned; ci++) put(ci, inPin, HH);
      for (let ci = ca; ci < ce; ci++) put(ci, inCells, 0);
    }
    pin.replaceChildren(inPin); cells.replaceChildren(inCells);
    // Header
    const mk = (ci) => {
      const c = cols[ci], h = el('button', `tb-h${typeOf(c) !== 'text' ? ' tb-num' : ''}`);
      h.type = 'button';
      h.style.left = `${X[ci]}px`; h.style.width = `${X[ci + 1] - X[ci]}px`;
      const s = el('span'), sorted = view.sort && view.sort.col === c, filtered = view.filters.some((f) => f.col === c);
      s.append(el('span', '', info.names[c] || (info.kind === 'xlsx' ? colName(c) : `Column ${c + 1}`)));
      if (sorted || filtered) s.append(el('i', '', `${sorted ? (view.sort.dir > 0 ? '▲' : '▼') : ''}${filtered ? '●' : ''}`));
      if (info.kind === 'xlsx' && info.header >= 0) h.append(el('small', '', colName(c)));
      h.append(s);
      if (ci === pinned - 1) h.classList.add('tb-last');
      h.setAttribute('aria-label', `${title(c)}: sort, filter and statistics`);
      h.onclick = () => openColumn(c);
      return h;
    };
    const keep = document.activeElement && head.contains(document.activeElement) ? document.activeElement._c : null;
    const hp = [el('div', 'tb-n tb-corner')], hc = [];
    Object.assign(hp[0].style, { top: '0', width: `${NW}px`, height: '100%' });
    for (let ci = 0; ci < pinned; ci++) hp.push(mk(ci));
    for (let ci = ca; ci < ce; ci++) hc.push(mk(ci));
    [...hp.slice(1), ...hc].forEach((h, q) => { h._c = q < pinned ? cols[q] : cols[ca + q - pinned]; if (h._c === keep) requestAnimationFrame(() => h.focus({ preventScroll: true })); });
    hpin.replaceChildren(...hp);
    head.replaceChildren(hpin, ...hc);
  }
  scroll.addEventListener('scroll', draw, { passive: true, signal: ctx.signal });
  let lastW = 0;
  const ro = new ResizeObserver(() => { if (!info) return; if (scroll.clientWidth !== lastW) { lastW = scroll.clientWidth; measure(); } else resize(); draw(); });
  ro.observe(scroll);

  // --- Selection -----------------------------------------------------------------
  async function select(i, c, show = true) {
    sel = { i, c };
    if (show) reveal(i, c);
    draw();
    const d = rowData(i);
    const r = d ? d.r : null;
    if (r === null) { barText.replaceChildren(el('b', '', title(c)), el('p', '', '…')); bar.hidden = false; const key = Math.floor((i - rowsAbove()) / CHUNK); const p = chunks.get(key); if (p && p.then) await p.catch(() => {}); if (sel && sel.i === i && sel.c === c && rowData(i)) select(i, c, false); return; }
    const v = await ask('cell', { r, c });
    if (!sel || sel.i !== i || sel.c !== c) return;
    sel.text = v.text;
    const where = info.kind === 'xlsx' ? `${colName(c)}${r + 1}${info.names[c] ? ` · ${info.names[c]}` : ''}` : `Row ${r + 1} · ${title(c)}`;
    barText.replaceChildren(el('b', '', where), el('p', '', v.text || 'Empty'));
    if (v.formula) barText.append(el('code', '', v.formula)); else if (v.raw) barText.append(el('code', '', v.raw));
    bar.hidden = false;
  }
  function clearSel() { sel = null; bar.hidden = true; draw(); }
  function reveal(i, c) {
    const y = i * RH, vh = scroll.clientHeight - HH, at = scroll.scrollTop * k;
    if (y < at) scroll.scrollTop = y / k; else if (y + RH > at + vh) scroll.scrollTop = (y + RH - vh + 4) / k;
    const ci = cols.indexOf(c);
    if (ci >= pinned) { const l = scroll.scrollLeft; if (X[ci] < l + X[pinned]) scroll.scrollLeft = X[ci] - X[pinned]; else if (X[ci + 1] > l + scroll.clientWidth) scroll.scrollLeft = Math.min(X[ci] - X[pinned], X[ci + 1] - scroll.clientWidth + 8); }
  }
  size.addEventListener('click', (e) => { const c = e.target.closest('.tb-c'); if (!c || !c._at) return; const [i, q] = c._at; if (sel && sel.i === i && sel.c === q) clearSel(); else select(i, q, false); scroll.focus({ preventScroll: true }); }, { signal: ctx.signal });
  barCopy.onclick = async () => { try { await navigator.clipboard.writeText(sel.text || ''); ctx.toast('Copied'); } catch (_) { getSelection().selectAllChildren(barText.querySelector('p')); ctx.toast('Selected: copy it with the browser'); } };
  barX.onclick = clearSel;

  // --- Sorting and filters ---------------------------------------------------------
  async function setView(v, { keepTop = false } = {}) {
    view = v;
    epoch++; chunks = new Map(); hits = new Set(); sel = null; bar.hidden = true;
    const r = await ask('view', { sort: v.sort, filters: v.filters });
    info.rows = r.rows;
    resize();
    if (!keepTop) scroll.scrollTop = 0;
    load(0); // ahead of the statistics, which take longer
    draw(); status(); if (find.isOpen()) find.close();
    if (!chartBox.hidden) drawChart();
  }
  function status() {
    const parts = [info.rows === info.total ? `${info.total.toLocaleString('en-US')} row${info.total === 1 ? '' : 's'}` : `${info.rows.toLocaleString('en-US')} of ${info.total.toLocaleString('en-US')} rows`, `${cols.length} column${cols.length === 1 ? '' : 's'}`];
    const f = view.filters.map((q) => `${q.col < 0 ? 'any' : title(q.col)}: ${q.text}`);
    if (f.length) parts.push(f.join(', '));
    const above = info.header >= 0 ? info.header : info.first;
    if (info.kind !== 'xlsx' && above > 0) parts.push(`${above} ${above === 1 ? 'line' : 'lines'} above the table`);
    if (info.hiddenCols.length) parts.push(`${info.hiddenCols.length} hidden column${info.hiddenCols.length === 1 ? '' : 's'}`);
    if (info.hiddenRows) parts.push(info.hiddenRows === 1 ? '1 row hidden in Excel is shown' : `${info.hiddenRows} rows hidden in Excel are shown`);
    if (info.noValue) parts.push('formulas without saved results');
    if (info.cut) parts.push('too many cells: only the first part is shown');
    ctx.status(parts.join(' · '));
    clearB.style.display = view.sort || view.filters.length ? '' : 'none';
  }

  const colPanel = panel('', () => scroll.focus({ preventScroll: true }));
  stage.append(colPanel.el);
  async function openColumn(c) {
    colPanel.setTitle(title(c));
    const box = el('div', 'tb-panel');
    colPanel.body.replaceChildren(box);
    colPanel.el.hidden = false;
    colPanel.el._c = c;
    const type = typeOf(c);
    const row = el('div', 'tb-row');
    const mkSort = (label, dir) => { const b = el('button', 'tb-btn', label), on = view.sort && view.sort.col === c && view.sort.dir === dir; b.type = 'button'; b.setAttribute('aria-pressed', String(!!on)); b.onclick = async () => { await setView({ ...view, sort: on ? null : { col: c, dir } }); openColumn(c); }; return b; };
    row.append(mkSort(type === 'text' ? 'Sort A to Z' : type === 'date' ? 'Oldest first' : 'Smallest first', 1), mkSort(type === 'text' ? 'Sort Z to A' : type === 'date' ? 'Newest first' : 'Largest first', -1));
    const field = el('label', 'tb-field', 'Filter'), input = el('input', 'du-input');
    const cur = view.filters.find((f) => f.col === c);
    Object.assign(input, { type: 'search', value: cur ? cur.text : '', placeholder: type === 'text' ? 'text, =exact, !not, empty' : type === 'date' ? '>2026-01-15, 2026-01..2026-02' : '>5, <=3.3, 10..20', autocapitalize: 'off', autocomplete: 'off', spellcheck: false, enterKeyHint: 'done' });
    let t = 0;
    const apply = async () => { clearTimeout(t); const text = input.value.trim(), old = view.filters.find((f) => f.col === c); if ((old ? old.text : '') === text) return; await setView({ ...view, filters: [...view.filters.filter((f) => f.col !== c), ...(text ? [{ col: c, text }] : [])] }); fill(); };
    input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(apply, 350); });
    input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { apply(); input.blur(); } });
    input.addEventListener('search', apply);
    field.append(input);
    const stats = el('div');
    stats.style.display = 'grid'; stats.style.gap = 'var(--space-14)';
    box.append(row, field, stats);
    if (type === 'number') { const b = el('button', 'tb-btn', 'Chart this column'); b.type = 'button'; b.onclick = () => { colPanel.el.hidden = true; chart = { x: info.suggest.x === c ? -1 : chart ? chart.x : info.suggest.x, y: [c] }; showChart(true); }; box.append(b); }
    async function fill() {
      const s = await ask('stats', { c });
      if (dead || colPanel.el._c !== c) return;
      const f = (v) => (s.type === 'date' ? fmtTime(v) : fmtNum(v, 6)), dl = el('dl', 'tb-stats');
      const add = (k2, v) => { const d = el('div'); d.append(el('dt', '', k2), el('dd', '', v)); dl.append(d); };
      const N = (v) => v.toLocaleString('en-US');
      if (s.n) { add('Smallest', f(s.min)); add(s.type === 'date' ? 'Middle' : 'Median', f(s.median)); add('Largest', f(s.max)); if (s.type !== 'date') { add('Mean', f(s.mean)); add('Std deviation', fmtNum(s.sd, 4)); add('Sum', f(s.sum)); add('5%', f(s.p5)); add('95%', f(s.p95)); } }
      add('Filled', N(s.filled)); add('Empty', N(s.empty)); add('Different', `${N(s.distinct)}${s.more ? '+' : ''}`);
      const parts = [];
      if (s.hist) {
        const w = el('div'), h = el('div', 'tb-hist'), m = Math.max(...s.hist.counts), ax = el('div', 'tb-axis');
        h.setAttribute('role', 'img'); h.setAttribute('aria-label', 'How the values are spread');
        const read = el('span');
        s.hist.counts.forEach((q, i) => { const b = el('i'); b.style.height = `${q ? Math.max(3, (q / m) * 100) : 0}%`; const lo = s.hist.lo + i * s.hist.step; b.title = `${f(lo)} to ${f(lo + s.hist.step)}: ${N(q)}`; b.addEventListener('pointerenter', () => { read.textContent = b.title; }); h.append(b); });
        ax.append(el('span', '', f(s.hist.lo)), read, el('span', '', f(s.hist.lo + s.hist.step * s.hist.counts.length)));
        w.append(h, ax); parts.push(w);
      }
      if (s.top && s.top.length) {
        const w = el('div', 'tb-top'), m = s.top[0][1];
        if (s.distinct > 1 && m > 1) { for (const [v, q] of s.top) { const b = el('button'); b.type = 'button'; b.title = 'Show only these'; const i = el('i'); i.style.width = `${(q / m) * 100}%`; b.append(el('span', '', v), el('em', '', N(q)), i); b.onclick = () => { input.value = `=${v}`; apply(); }; w.append(b); } parts.push(w); }
      }
      parts.push(dl);
      stats.replaceChildren(...parts);
    }
    fill();
  }

  // --- Chart -----------------------------------------------------------------------
  const chartBox = el('div', 'tb-chart'), pick = el('div', 'tb-pick'), plotBox = el('div', 'tb-plotbox');
  chartBox.hidden = true;
  chartBox.append(pick, plotBox); stage.append(chartBox);
  let chart = st.chart || null, plot = null, chartSeq = 0;
  async function drawChart() {
    if (!chart) chart = { ...info.suggest, y: [...info.suggest.y] };
    if (!plot) plot = new QuickChart(plotBox, { dark: ctx.dark, name: title, signal: ctx.signal });
    plot.keep(chart.y);
    const left = pick.scrollLeft;
    const lab = el('label', '', 'Across'), sx = el('select');
    sx.append(new Option('Row number', -1));
    for (const c of cols) if (typeOf(c) !== 'text' || info.rows <= 60) sx.append(new Option(title(c).slice(0, 60), c));
    sx.value = String(chart.x);
    if (sx.selectedIndex < 0) { sx.value = '-1'; chart.x = -1; }
    sx.onchange = () => { chart.x = Number(sx.value); delete chart.log; drawChart(); };
    lab.append(sx);
    const chips = cols.filter((c) => typeOf(c) === 'number' && c !== chart.x).slice(0, 60).map((c) => {
      const b = el('button', 'tb-chip'), dot = el('i'), on = chart.y.includes(c);
      b.type = 'button'; b.setAttribute('aria-pressed', String(on)); b.append(dot, el('span', '', title(c)));
      if (on) dot.style.background = plot.color(c);
      b.onclick = () => { if (on) chart.y = chart.y.filter((q) => q !== c); else { if (chart.y.length >= MAX_SERIES) { ctx.toast(`${MAX_SERIES} columns at a time`); return; } chart.y = [...chart.y, c]; } drawChart(); };
      return b;
    });
    pick.replaceChildren(lab, ...chips);
    pick.scrollLeft = left;
    const my = ++chartSeq, ys = chart.y.filter((c) => c !== chart.x && c < info.cols);
    const d = await ask('series', { x: chart.x, ys });
    if (my !== chartSeq || chartBox.hidden) return;
    const xs = d.series[0] ? d.series[0].x : [], span = d.kind === 'bar' || d.xType !== 'number' || !xs.length ? null : [Math.min(...xs.filter(Number.isFinite)), Math.max(...xs.filter(Number.isFinite))];
    const canLog = !!span && span[0] > 0 && span[1] / span[0] > 20;
    // A frequency sweep has most of its points in the first few per cent of the axis.
    d.log = canLog && (chart.log !== undefined ? chart.log : span[1] / span[0] > 500 && xs[xs.length >> 1] < span[1] * 0.1 && xs[xs.length >> 1] < Math.max(xs[0], xs[xs.length - 1]) * 0.1);
    if (canLog) { const b = el('button', 'tb-chip', 'Log axis'); b.type = 'button'; b.setAttribute('aria-pressed', String(d.log)); b.onclick = () => { chart.log = !d.log; drawChart(); }; lab.after(b); }
    d.xName = chart.x < 0 ? (view.sort ? 'Row in this order' : 'Row number') : title(chart.x);
    plot.set(d);
  }
  function showChart(on) { chartBox.hidden = !on; chartB.setAttribute('aria-pressed', String(on)); if (on) { colPanel.el.hidden = true; if (find.isOpen()) find.close(); clearSel(); drawChart(); } else scroll.focus({ preventScroll: true }); }

  // --- Sheets and tools ---------------------------------------------------------------
  const tabs = el('div', 'tb-sheets');
  if (book.sheets && book.sheets.length > 1) {
    tabs.setAttribute('role', 'tablist');
    book.sheets.forEach((s, i) => { const b = el('button', '', s.hidden ? `${s.name} (hidden)` : s.name); b.type = 'button'; b.setAttribute('role', 'tab'); b.onclick = () => { if (i !== sheet) openSheet(i); }; tabs.append(b); });
    root.append(tabs);
  }
  async function openSheet(i, keep) {
    let next;
    try { next = await ask('sheet', { i, header: keep && keep.header }); } catch (e) { if (!info) throw e; ctx.toast(e.message); return; }
    if (!keep) ownHeader = null;
    sheet = i; await use(next, keep);
  }
  async function use(next, keep) {
    info = next; view = { sort: null, filters: [] };
    epoch++; chunks = new Map(); hits = new Set(); sel = null; bar.hidden = true; colPanel.el.hidden = true;
    if (!keep) chart = null;
    top = await ask('top');
    [...tabs.children].forEach((b, q) => { b.setAttribute('aria-selected', String(q === sheet)); if (q === sheet && b.scrollIntoView) b.scrollIntoView({ block: 'nearest', inline: 'nearest' }); });
    headB.setAttribute('aria-pressed', String(info.header >= 0));
    canChart = info.types.includes('number') && info.total > 0;
    chartB.style.display = canChart ? '' : 'none';
    lastW = scroll.clientWidth;
    measure();
    scroll.scrollTop = scroll.scrollLeft = 0;
    if (keep && ((keep.sort && keep.sort.col < info.cols) || (keep.filters && keep.filters.length))) await setView({ sort: keep.sort && keep.sort.col < info.cols ? keep.sort : null, filters: keep.filters.filter((f) => f.col < info.cols) });
    status(); render();
    empty.hidden = info.cols > 0 && n > 0;
    empty.textContent = book.sheets && book.sheets[sheet].chart ? 'This sheet is a chart, which is not shown here.' : view.filters.length ? 'No rows match the filter.' : 'This table is empty.';
    if (!canChart && !chartBox.hidden) showChart(false); else if (!chartBox.hidden) drawChart();
  }
  const empty = el('p', 'du-note');
  empty.hidden = true; empty.style.position = 'absolute'; empty.style.top = '60px';
  stage.append(empty);

  let found = [], canChart = false;
  const find = findBar({
    signal: ctx.signal, placeholder: 'Find in table',
    async run(q) {
      found = q ? await ask('find', { q }) : [];
      const off = rowsAbove();
      hits = new Set();
      for (let i = 0; i < found.length; i += 2) hits.add((found[i] + off) * 16384 + found[i + 1]);
      draw();
      return found.length / 2;
    },
    show(i) { select(found[i * 2] + rowsAbove(), found[i * 2 + 1]); },
    onClose: () => { hits = new Set(); draw(); scroll.focus({ preventScroll: true }); },
  });
  root.prepend(find.el);
  const chartB = ctx.button({ label: 'Chart', title: 'Chart of the number columns', pressed: false, onClick: () => showChart(chartBox.hidden) });
  ctx.button({ label: 'Find', onClick: () => { if (!chartBox.hidden) showChart(false); if (find.isOpen()) find.close(); else find.open(); } });
  const clearB = ctx.button({ label: 'Clear filters', title: 'Clear sorting and filters', onClick: () => { colPanel.el.hidden = true; setView({ sort: null, filters: [] }); } });
  const headB = ctx.button({ label: 'Header row', title: 'The first row names the columns', pressed: false, onClick: async () => { ownHeader = info.header >= 0 ? -1 : Math.max(0, info.first); await use(await ask('header', { header: ownHeader })); } });

  scroll.addEventListener('keydown', (e) => {
    if (e.target !== scroll && !scroll.contains(e.target)) return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'c' && sel && getSelection().isCollapsed) { e.preventDefault(); barCopy.onclick(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const step = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], PageUp: [-Math.floor(scroll.clientHeight / RH) + 2, 0], PageDown: [Math.floor(scroll.clientHeight / RH) - 2, 0] }[e.key];
    if (e.key === 'Escape' && sel) { e.preventDefault(); e.stopPropagation(); clearSel(); } else if (e.key === 'Home') { e.preventDefault(); if (sel) select(0, sel.c); else scroll.scrollTop = 0; } else if (e.key === 'End') { e.preventDefault(); if (sel) select(n - 1, sel.c); else scroll.scrollTop = scroll.scrollHeight; } else if (step && n && cols.length) {
      e.preventDefault();
      if (!sel) { select(Math.min(n - 1, firstRow()), cols[0]); return; }
      const ci = Math.max(0, Math.min(cols.length - 1, cols.indexOf(sel.c) + step[1]));
      select(Math.max(0, Math.min(n - 1, sel.i + step[0])), cols[ci]);
    }
  }, { signal: ctx.signal });
  root.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'f') { e.preventDefault(); find.open(); } }, { signal: ctx.signal });
  pinchZoom(scroll, {
    signal: ctx.signal,
    apply(q, x, y) { const ox = scroll.scrollLeft + x, oy = scroll.scrollTop + y; size.style.transformOrigin = `${ox}px ${oy}px`; size.style.transform = `scale(${Math.max(0.6, Math.min(2, q))})`; },
    commit(q, x, y) { size.style.transform = ''; const z = Math.max(0.6, Math.min(2, zoom * q)), r = (scroll.scrollTop * k + y - HH) / RH, cx = (scroll.scrollLeft + x) / W; zoom = Math.abs(z - 1) < 0.04 ? 1 : z; measure(); scroll.scrollTop = Math.max(0, r * RH - y + HH) / k; scroll.scrollLeft = cx * W - x; draw(); },
  });

  if (st.header != null) ownHeader = st.header;
  try { await openSheet(sheet, st.sheet !== undefined ? { sort: st.sort, filters: st.filters || [], header: st.header } : null); } catch (e) { stop(); ro.disconnect(); root.remove(); throw e; }
  if (st.top !== undefined) { scroll.scrollTop = st.top; scroll.scrollLeft = st.left; }
  if (st.sel && st.sel.i < n) select(st.sel.i, st.sel.c, false);
  if (st.charting && canChart) showChart(true);
  render();
  scroll.focus({ preventScroll: true });

  return {
    dispose() { stop(); ro.disconnect(); if (raf) cancelAnimationFrame(raf); if (plot) plot.dispose(); root.remove(); },
    state: () => ({ sheet, sheetName: book.sheets ? book.sheets[sheet].name : undefined, header: ownHeader, sort: view.sort, filters: view.filters, top: scroll.scrollTop, left: scroll.scrollLeft, sel: sel && { i: sel.i, c: sel.c }, zoom, chart, charting: !chartBox.hidden }),
    // The copy shifts its content instead of scrolling, where sticky does nothing.
    snapshot: () => (chartBox.hidden ? domSnapshot(stage, { css: `.tb-head{transform:translateY(${scroll.scrollTop}px)}.tb-hpin,.tb-pin{transform:translateX(${scroll.scrollLeft}px)}` }) : domSnapshot(chartBox)),
    context() {
      const s = book.sheets ? `sheet "${book.sheets[sheet].name}", ` : '';
      const f = view.filters.length ? `, filtered by ${view.filters.map((q) => `${q.col < 0 ? 'any column' : title(q.col)} ${q.text}`).join(' and ')}` : '';
      if (!chartBox.hidden && chart) return `${s}a chart of ${chart.y.map(title).join(', ')} against ${chart.x < 0 ? 'the row number' : title(chart.x)}${f}`;
      if (sel) { const d = rowData(sel.i); return `${s}${info.kind === 'xlsx' ? `cell ${colName(sel.c)}${d ? d.r + 1 : ''}` : `line ${d ? d.r + 1 : ''}, column "${title(sel.c)}"`}${sel.text ? ` = ${sel.text.slice(0, 120)}` : ''}${f}`; }
      const a = rowData(firstRow()); return `${s}rows from ${a ? a.r + 1 : 1}${f}`;
    },
  };
}
