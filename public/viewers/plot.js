// Curves: Touchstone S-parameters (.s1p–.s4p) and SPICE simulation output
// (.raw from LTspice, ngspice, Xyce). Parsing is in plot-parse.js, run by a
// worker; the canvas is plot-chart.js (and plot-smith.js); this module is what
// they have in common with the viewer host: which curves are shown, the
// toolbar, the readout under the chart, and the picker.
//
// plotColumns() draws columns that are already in memory with the same chart,
// for the table viewer.
import { looksLikeRaw, magnitude, decibels, phase, groupDelay, parseStepLog } from './plot-parse.js';
import { Chart, SLOTS, onTheme, runColor, themeOf } from './plot-chart.js';
import { Smith } from './plot-smith.js';
import { dateFull, fmt, fmtAt, parseSI, valueAt, wantsLog } from './plot-math.js';

const UNITS = {
  voltage: 'V', current: 'A', device_current: 'A', subckt_current: 'A', time: 's', frequency: 'Hz', power: 'W',
  resistance: 'Ω', impedance: 'Ω', admittance: 'S', temperature: '°C', 'temp-sweep': '°C', 'res-sweep': 'Ω',
  'voltage-density': 'V/√Hz', 'current-density': 'A/√Hz', charge: 'C', capacitance: 'F', phase: '°', decibel: 'dB',
};
const GROUP = { V: 'Voltages', A: 'Currents', W: 'Power', Ω: 'Impedance' };
const PICK_MAX = 300;    // rows the picker shows at once
const TABLE_MAX = 60;    // rows of the readout
const RAW_MAX = 1.2e9;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
const btn = (cls, text, onClick) => { const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', onClick); return b; };

// ---- the file, in a worker --------------------------------------------------

function openWorker(signal) {
  let w = null, local = null, seq = 0;
  const waiting = new Map();
  const fail = (e) => { for (const p of waiting.values()) p.reject(e); waiting.clear(); };
  try {
    w = new Worker(new URL('plot-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = ({ data }) => {
      const p = waiting.get(data.id);
      waiting.delete(data.id);
      if (p) { if (data.error) p.reject(new Error(data.error)); else p.resolve(data.result); }
    };
    w.onerror = (e) => { e.preventDefault(); fail(new Error('The plot could not be read (out of memory, or this browser is too old).')); };
  } catch (_) { w = null; }
  const abort = () => { if (w) w.terminate(); fail(new DOMException('closed', 'AbortError')); };
  signal.addEventListener('abort', abort);
  return {
    async call(op, arg, move) {
      if (signal.aborted) throw new DOMException('closed', 'AbortError');
      if (!w) { // no module workers: do it here
        if (!local) local = await import('./plot-worker.js');
        return op === 'load' ? local.load(arg) : local.column(arg);
      }
      return new Promise((resolve, reject) => { const id = ++seq; waiting.set(id, { resolve, reject }); w.postMessage({ id, op, ...arg }, move || []); });
    },
    dispose() { signal.removeEventListener('abort', abort); if (w) w.terminate(); },
  };
}

export async function mount(body, ctx) {
  const ports = /^s(\d+)p$/.exec(ctx.ext);
  const buf = await ctx.bytes();
  if (!ports && !looksLikeRaw(new Uint8Array(buf, 0, Math.min(256, buf.byteLength)))) {
    throw Object.assign(new Error('This .raw file is not SPICE output'), { useSource: true });
  }
  if (buf.byteLength > RAW_MAX) throw new Error('This simulation file is too large to draw here. Use Download, or ask the agent for fewer signals.');
  await ctx.css('plot.css');
  const worker = openWorker(ctx.signal);
  let plots;
  try {
    // The worker takes the bytes over; nothing here reads them again.
    plots = await worker.call('load', { kind: ports ? 'touchstone' : 'raw', buf, ports: ports ? +ports[1] : 0 }, [buf]);
    if (plots.some((p) => p.steps && !p.runNames)) {
      const want = ctx.name.replace(/\.raw$/i, '.log'), near = await ctx.siblings().catch(() => []);
      const log = near.some((f) => f.name === want) ? await ctx.sibling(want) : null;
      const names = log ? parseStepLog(log) : [];
      for (const p of plots) if (p.steps && names.length === p.runs.length) p.runNames = names;
    }
  } catch (e) { worker.dispose(); throw e; }
  const datasets = plots.map((p, i) => ({
    ...p,
    vars: p.vars.map((v) => ({ name: v.name, unit: density(p, unitOf(v.type)) })),
    x: { name: p.x.type === 'frequency' ? 'Frequency' : p.x.type === 'time' ? 'Time' : p.x.name, unit: unitOf(p.x.type) },
    column: (k) => worker.call('column', { plot: i, index: k }),
  }));
  const view = new View(body, ctx, datasets);
  try { await view.start(ctx.state); } catch (e) { view.dispose(); worker.dispose(); throw e; }
  return view.handle(() => worker.dispose());
}
// LTspice calls a noise density a plain voltage; the title says better.
const density = (p, u) => (/noise spectral density/i.test(p.title) && (u === 'V' || u === 'A') ? `${u}/√Hz` : u);
function unitOf(type) { return UNITS[type] || (/voltage/.test(type) ? 'V' : /current/.test(type) ? 'A' : ''); }

// Draw columns of numbers.
//   x       { name, unit?, time?, values } or a plain array. time: values are
//           milliseconds since 1970 and the axis shows dates.
//   series  [{ name, unit?, values }]; null, '' and text count as gaps
//   ctx     the viewer context: button, status, css, signal, state are used
// -> Promise of a viewer handle { dispose, state, snapshot, context }
export async function plotColumns(body, { x, series, ctx }) {
  const num = (a) => {
    if (a instanceof Float64Array || a instanceof Float32Array) return a;
    const o = new Float64Array(a.length);
    for (let i = 0; i < o.length; i++) { const v = a[i]; o[i] = v === null || v === undefined || v === '' ? NaN : Number(v); }
    return o;
  };
  const { findRuns } = await import('./plot-parse.js');
  await ctx.css('plot.css');
  const spec = x && x.values ? x : { name: 'Row', values: x };
  let xs = spec.values ? num(spec.values) : Float64Array.from(series[0].values, (_, i) => i + 1);
  let cols = series.map((s) => num(s.values));
  // A row without an x has no place on the axis.
  if (xs.some(Number.isNaN)) {
    const keep = []; for (let i = 0; i < xs.length; i++) if (!Number.isNaN(xs[i])) keep.push(i);
    const cut = (a) => Float64Array.from(keep, (i) => a[i]);
    xs = cut(xs); cols = cols.map(cut);
  }
  if (!xs.length) throw new Error('There are no numbers in the column chosen for the x axis.');
  const view = new View(body, ctx, [{
    source: 'columns', title: '', n: xs.length, complex: false, notes: [], xs, ...findRuns(xs), steps: false,
    x: { name: spec.name || 'Row', unit: spec.unit || '', time: !!spec.time },
    vars: series.map((s) => ({ name: String(s.name), unit: s.unit || '' })), column: async (i) => ({ re: cols[i], im: null }),
  }]);
  await view.start(ctx.state || { sel: series.slice(0, SLOTS).map((s) => String(s.name)) });
  return view.handle();
}

// ---- the view ---------------------------------------------------------------

const PANES = { db: 'Magnitude', mag: 'Magnitude', phase: 'Phase', delay: 'Group delay' };

class View {
  constructor(body, ctx, datasets) {
    this.body = body; this.ctx = ctx; this.datasets = datasets;
    this.sel = [];             // [{ i, key, slot, label, unit, re, im, …derived }]
    this.cache = new Map();
    this.show = { db: true, mag: false, phase: true, delay: false };
    this.smith = false; this.unwrap = false; this.logY = false;
    this.root = el('div', 'plot');
    this.main = el('div', 'plot-main');
    this.area = el('div', 'plot-area');
    this.round = el('div', 'plot-area');
    this.round.hidden = true;
    this.main.append(this.area, this.round);
    this.side = el('div', 'plot-side');
    this.root.append(this.main, this.side);
    body.replaceChildren(this.root);
  }

  async start(st) {
    // A file of several analyses opens on the first one that is a curve.
    this.pi = st && this.datasets[st.plot] ? st.plot : Math.max(0, this.datasets.findIndex((d) => d.n > 1));
    this.tools();
    this.offTheme = onTheme(() => this.table());
    await this.load(st);
  }

  // Switch to one of the file's analyses.
  async load(st = null) {
    const d = this.d = this.datasets[this.pi];
    this.cache.clear();
    if (this.chart) { this.chart.dispose(); this.chart = null; }
    if (this.sm) { this.sm.dispose(); this.sm = null; }
    this.isS = d.source === 'touchstone' && d.kind === 'S';
    this.names = d.source === 'touchstone' ? ['M1', 'M2', 'M3', 'M4'] : ['A', 'B', 'C', 'D'];
    const bits = [d.title];
    if (d.source === 'touchstone') bits.push(`${d.ports}-port ${d.kind}-parameters`, `${(d.z0.every((z) => z === d.z0[0]) ? [d.z0[0]] : d.z0).map((z) => fmt(z)).join('/')} Ω`);
    if (d.n > 1) bits.push(`${d.n.toLocaleString('en')} points`);
    if (d.steps) bits.push(`${d.runs.length} runs`);
    if (d.noise && d.noise.length) bits.push(`noise data (${d.noise.length} points) not drawn`);
    this.ctx.status([...bits, ...d.notes.slice(0, 3)].filter(Boolean).join(' · '));
    this.op = d.n === 1; // an operating point: values, not curves
    this.root.classList.toggle('plot-op', this.op);
    if (this.op) { await this.values(); this.sync(); return; }

    this.chart = new Chart(this.area, { cursorNames: this.names, snap: d.source !== 'spice', onCursors: () => this.table(), onView: () => this.table() });
    this.chart.tipFill = (tip, x) => this.tip(tip, x);
    const [s0, e0] = d.runs[0];
    this.chart.setData({ xs: d.xs, runs: d.runs, sorted: d.sorted, steps: d.steps, x: d.x, logX: !d.x.time && (d.log || wantsLog(d.xs, s0, e0)) });
    let want = [];
    if (st && Array.isArray(st.sel)) want = st.sel.map((n) => d.vars.findIndex((v) => v.name === n)).filter((i) => i >= 0);
    if (!want.length) want = this.defaults();
    if (st) {
      if (d.complex && st.show) Object.assign(this.show, st.show);
      this.unwrap = !!st.unwrap; this.logY = !!st.logY;
      this.smith = !!st.smith && this.isS;
    } else this.logY = !d.complex && /√Hz$/.test(d.vars[want[0]].unit); // spectra
    for (const i of want.slice(0, SLOTS)) await this.add(i);
    if (st && st.view) {
      const v = st.view, c = this.chart;
      if (typeof v.logX === 'boolean') c.setLogX(v.logX);
      this.refresh();
      if (Array.isArray(v.x) && v.x.every(Number.isFinite)) c.setRange(v.x[0], v.x[1]);
      if (v.y) c.yr = v.y;
      if (v.run >= 0 && v.run < d.runs.length) c.run = v.run;
      c.byRun = this.sel.length === 1;
      c.focus = this.sel.some((t) => t.key === v.focus) ? v.focus : null;
      for (const x of (v.cursors || []).slice(0, 4)) c.setCursor(c.cursors.length, x);
      if (c.cursors[v.active]) c.active = v.active;
    }
    this.refresh();
  }

  // What a person would look at first.
  defaults() {
    const { d } = this;
    if (d.source === 'touchstone') {
      const p = d.ports, at = (r, c) => (r - 1) * p + c - 1;
      if (p === 1) return [0];
      return Array.from({ length: Math.min(p, 4) }, (_, k) => at(k + 1, 1));
    }
    if (d.source !== 'spice') return d.vars.slice(0, 4).map((_, i) => i);
    const score = (n, u) => (/^v?\(?onoise|onoise_spectrum/i.test(n) ? 0 : /^v\((v?out\w*|output)\)$|^v?out$/i.test(n) ? 0 : /^v\((v?in\w*|input)\)$/i.test(n) ? 1 : u === 'V' && !/[#:.]|n\d{3}|net/i.test(n) ? 2 : u === 'V' ? 3 : /√Hz/.test(u) ? 2 : 4);
    return d.vars.map((v, i) => ({ i, s: score(v.name, v.unit) })).sort((a, b) => a.s - b.s || a.i - b.i).slice(0, d.steps ? 1 : 3).map((x) => x.i).sort((a, b) => a - b);
  }

  async add(i) {
    const { d } = this, v = d.vars[i], key = String(i);
    if (this.sel.some((t) => t.key === key)) return;
    if (!this.cache.has(key)) this.cache.set(key, await d.column(i));
    if (this.d !== d || this.sel.some((t) => t.key === key)) return;
    const used = new Set(this.sel.map((t) => t.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    // A curve keeps its colour while others come and go.
    this.sel.push({ i, key, slot, label: v.name, unit: v.unit, ...this.cache.get(key), made: {} });
  }
  remove(key) {
    this.sel = this.sel.filter((t) => t.key !== key);
    if (this.chart.focus === key) this.chart.focus = null;
  }
  curve(t, what) {
    const { d } = this, id = what === 'phase' && this.unwrap ? 'unwrapped' : what;
    if (!t.made[id]) {
      t.made[id] = what === 'db' ? decibels(t.re, t.im) : what === 'mag' ? magnitude(t.re, t.im)
        : what === 'phase' ? phase(t.re, t.im, this.unwrap ? d.runs : null) : what === 'delay' ? groupDelay(d.xs, t.re, t.im, d.runs) : t.re;
    }
    return t.made[id];
  }
  unit(t, what) { return what === 'db' ? 'dB' : what === 'phase' ? '°' : what === 'delay' ? 's' : t.unit; }

  refresh() {
    if (!this.chart) { this.sync(); return; }
    const { d, chart } = this;
    const panes = [];
    if (d.complex) {
      for (const what of ['db', 'mag', 'phase', 'delay']) {
        if (!this.show[what]) continue;
        const units = [...new Set(this.sel.map((t) => this.unit(t, what)))];
        const unit = units.length === 1 ? units[0] : '';
        panes.push({ id: what, title: PANES[what], unit, log: what === 'mag' && this.logY, floor: what === 'db' ? 160 : 0, traces: this.sel.map((t) => ({ ...t, y: this.curve(t, what) })) });
      }
    } else {
      // One pane per unit: volts and amps never share a scale.
      for (const t of this.sel) {
        let p = panes.find((q) => q.id === `u:${t.unit}`);
        if (!p) { p = { id: `u:${t.unit}`, title: { V: 'Voltage', A: 'Current', W: 'Power' }[t.unit] || (t.unit ? '' : 'Value'), unit: t.unit, log: this.logY, traces: [] }; panes.push(p); }
        p.traces.push({ ...t, y: t.re });
      }
      if (panes.length === 1 && this.sel.length === 1) panes[0].title = this.sel[0].label;
    }
    chart.byRun = this.sel.length === 1;
    chart.setPanes(panes);
    this.area.hidden = this.smith;
    this.round.hidden = !this.smith;
    if (this.smith) {
      if (!this.sm) this.sm = new Smith(this.round, { names: this.names, onPick: (f) => chart.setCursor(chart.cursors.length ? chart.active : 0, f) });
    }
    this.table();
    this.sync();
  }
  // Curves that mean something on a Smith chart: reflections, else whatever is picked.
  smithTraces() {
    const { ports } = this.d, own = this.sel.filter((t) => t.i % (ports + 1) === 0);
    return own.length ? own : this.sel;
  }

  // ---- toolbar ------------------------------------------------------------
  tools() {
    const b = (o) => this.ctx.button(o);
    const d = this.datasets;
    if (d.length > 1) this.bPlot = b({ label: 'Analysis', title: 'Choose the analysis to show', onClick: () => this.pickPlot() });
    this.bPick = b({ label: 'Signals', icon: 'chart', title: 'Choose which curves to show', onClick: () => this.pick() });
    this.bMark = b({ label: '+ Cursor', title: 'Add a cursor', onClick: () => { if (!this.chart.addCursor()) this.ctx.toast('Four cursors is the most. Tap one in the table to move or remove it.'); } });
    this.bRun = b({ label: 'Runs', title: 'Choose which run to show', onClick: () => this.pickRun() });
    this.bFit = b({ label: 'Fit', title: 'Show everything', onClick: () => { if (this.smith) this.sm.pz.fit(); else this.chart.fit(); this.table(); } });
    const pane = (what) => () => {
      const s = this.show;
      if (this.smith) { this.smith = false; s[what] = true; } else s[what] = !s[what];
      if (what === 'db' && s.db) s.mag = false;
      if (what === 'mag' && s.mag) s.db = false;
      if (!Object.values(s).some(Boolean)) s[what] = true;
      this.refresh();
    };
    this.bDb = b({ label: 'dB', title: 'Magnitude in decibels', pressed: false, onClick: pane('db') });
    this.bMag = b({ label: 'Linear', title: 'Magnitude, linear', pressed: false, onClick: pane('mag') });
    this.bPhase = b({ label: 'Phase', title: 'Phase in degrees', pressed: false, onClick: pane('phase') });
    this.bDelay = b({ label: 'Group delay', title: 'Group delay', pressed: false, onClick: pane('delay') });
    this.bSmith = b({ label: 'Smith', title: 'Smith chart', pressed: false, onClick: () => { this.smith = !this.smith; this.refresh(); } });
    this.bUnwrap = b({ label: 'Unwrap', title: 'Continuous phase instead of ±180°', pressed: false, onClick: () => { this.unwrap = !this.unwrap; delete this.chart.yr.phase; this.refresh(); } });
    this.bLogX = b({ label: 'Log x', title: 'Logarithmic x axis', pressed: false, onClick: () => { this.chart.setLogX(!this.chart.logX); this.refresh(); } });
    this.bLogY = b({ label: 'Log y', title: 'Logarithmic y axis', pressed: false, onClick: () => { this.logY = !this.logY; this.chart.yr = {}; this.refresh(); } });
  }
  sync() {
    const { d, chart } = this, c = !!d.complex && !this.op, p = (b, on) => b.setAttribute('aria-pressed', String(!!on));
    const show = (b, on) => { b.hidden = !on; b.style.display = on ? '' : 'none'; };
    for (const b of [this.bPick, this.bMark, this.bFit]) show(b, !this.op);
    for (const b of [this.bDb, this.bMag, this.bPhase, this.bDelay]) show(b, c);
    show(this.bSmith, c && this.isS);
    show(this.bUnwrap, c && this.show.phase && !this.smith);
    show(this.bRun, !this.op && d.steps);
    show(this.bLogX, !this.op && chart.canLogX() && !this.smith);
    show(this.bLogY, !this.op && !this.smith && (!c || this.show.mag));
    const s = this.show, on = (k) => !this.smith && s[k];
    p(this.bDb, on('db')); p(this.bMag, on('mag')); p(this.bPhase, on('phase')); p(this.bDelay, on('delay'));
    p(this.bSmith, this.smith); p(this.bUnwrap, this.unwrap); p(this.bLogY, this.logY);
    const label = (b, t) => { const e = b && b.querySelector('span'); if (e) e.textContent = t; };
    if (!this.op) {
      p(this.bLogX, chart.logX);
      label(this.bRun, chart.run >= 0 ? this.runName(chart.run) : `All ${d.runs.length} runs`);
      label(this.bMark, d.source === 'touchstone' ? '+ Marker' : '+ Cursor');
      label(this.bPick, d.source === 'touchstone' ? 'Parameters' : d.source === 'columns' ? 'Columns' : 'Signals');
    }
    if (this.bPlot) label(this.bPlot, `${this.pi + 1}/${this.datasets.length} ${d.title || 'Analysis'}`.slice(0, 32));
  }
  runName(r) { return (this.d.runNames && this.d.runNames[r]) || `Run ${r + 1}`; }

  // ---- readout ------------------------------------------------------------
  fx(x) { const [a, b] = this.chart.range(); return this.d.x.time ? dateFull(x) : fmtAt(x, this.d.x.unit, b - a); }

  // The lines of a readout cell for one curve at one x.
  cell(t, run, x) {
    const { d, chart } = this;
    const ats = (y) => valueAt(d.xs, y, d.runs[run], x, chart.snap);
    if (!d.sorted) return null;
    if (this.smith) {
      const r = ats(t.re), m = ats(t.im);
      return r && m ? smithLines(r.y, m.y, d.z0[Math.floor(t.i / d.ports)]) : null;
    }
    if (!d.complex) { const v = ats(t.re); return v ? [fmt(v.y, t.unit, 5)] : null; }
    const out = [];
    for (const what of ['db', 'mag', 'phase', 'delay']) {
      if (!this.show[what]) continue;
      const v = ats(this.curve(t, what));
      if (!v) return null;
      out.push(fmt(v.y, this.unit(t, what), 4));
    }
    return out;
  }
  delta(t, run, x1, x2) {
    const { d, chart } = this;
    if (this.smith || !d.sorted) return [];
    const list = d.complex ? ['db', 'mag', 'phase', 'delay'].filter((w) => this.show[w]) : ['re'];
    return list.map((w) => {
      const y = this.curve(t, w), a = valueAt(d.xs, y, d.runs[run], x1, chart.snap), b = valueAt(d.xs, y, d.runs[run], x2, chart.snap);
      return a && b ? fmt(b.y - a.y, w === 're' ? t.unit : this.unit(t, w), 4) : '–';
    });
  }
  color(t, run) {
    const T = themeOf(this.root);
    return this.d.steps && this.sel.length === 1 && this.chart.run < 0 ? runColor(T, run, this.d.runs.length) : T.series[t.slot % SLOTS];
  }

  table() {
    if (!this.chart || this.dead) return;
    // Once per frame is enough while a finger drags a cursor.
    if (!this.tableRaf) this.tableRaf = requestAnimationFrame(() => { this.tableRaf = 0; this.fillTable(); });
    if (this.sm && this.smith) this.sm.set({ freq: this.d.xs, traces: this.smithTraces(), cursors: this.chart.cursors, active: this.chart.active, focus: this.chart.focus });
  }
  fillTable() {
    if (!this.chart || this.dead) return;
    const { d, chart } = this, cur = chart.cursors;
    const list = this.smith ? this.smithTraces() : this.sel;
    const runs = d.steps ? chart.shownRuns() : [0];
    const scroll = this.scroller ? [this.scroller.scrollLeft, this.scroller.scrollTop] : null;
    const tb = el('table', 'plot-table'), head = el('tr'), th = tb.createTHead();
    th.append(head);
    const corner = el('th', 'plot-name', d.x.time ? 'Date' : d.x.name);
    head.append(corner);
    if (cur.length) {
      cur.forEach((c, i) => {
        const h = el('th'), b = btn('plot-cur', '', () => { chart.active = i; chart.render(); this.editing = this.editing === i ? null : i; this.table(); });
        b.setAttribute('aria-pressed', String(i === chart.active));
        b.title = `Cursor ${this.names[i]}: set, search or remove`;
        b.append(el('span', 'plot-chip', this.names[i]), el('span', '', this.fx(c.x)));
        h.append(b); head.append(h);
      });
      if (cur.length > 1 && !this.smith) {
        const dx = cur[1].x - cur[0].x, h = el('th', 'plot-delta');
        h.append(el('span', '', `Δ ${d.x.time ? `${fmt(dx / 1000)}s` : fmt(dx, d.x.unit, 5)}`));
        if (d.x.unit === 's' && dx) h.append(el('small', '', `1/Δ ${fmt(1 / Math.abs(dx), 'Hz')}`));
        head.append(h);
      }
    } else head.append(el('th', '', 'Min'), el('th', '', 'Max'));

    const rows = tb.createTBody();
    let count = 0;
    for (const t of list) for (const r of runs) {
      if (++count > TABLE_MAX) break;
      const tr = el('tr'), name = el('td', 'plot-name');
      const b = btn('plot-row', '', () => { chart.focus = chart.focus === t.key ? null : t.key; chart.render(); this.table(); });
      b.setAttribute('aria-pressed', String(chart.focus === t.key));
      const key = el('i', 'plot-key');
      key.style.background = this.color(t, r);
      const label = d.steps ? (list.length > 1 ? `${t.label} · ${this.runName(r)}` : this.runName(r)) : t.label;
      b.append(key, el('span', '', label));
      b.title = label;
      name.append(b); tr.append(name);
      if (chart.focus && chart.focus !== t.key) tr.className = 'plot-off';
      const cell = (lines) => { const td = el('td'); (lines || ['–']).forEach((s, i) => td.append(el(i ? 'small' : 'span', '', s))); tr.append(td); };
      if (cur.length) {
        for (const c of cur) cell(this.cell(t, r, c.x));
        if (cur.length > 1 && !this.smith) cell(this.delta(t, r, cur[0].x, cur[1].x));
      } else {
        const list2 = d.complex ? (this.smith ? ['db'] : ['db', 'mag', 'phase', 'delay'].filter((w) => this.show[w])) : ['re'];
        const ex = list2.map((w) => [chart.extent(this.curve(t, w), false, [r]), w === 're' ? t.unit : this.unit(t, w)]);
        for (const k of [0, 1]) cell(ex.map(([e, u]) => (Number.isFinite(e[k]) ? fmt(e[k], u, 4) : '–')));
      }
      rows.append(tr);
    }
    const parts = [];
    if (this.editing !== null && this.editing !== undefined && cur[this.editing]) parts.push(this.editor()); else { this.editing = null; this.ed = null; }
    this.scroller = el('div', 'plot-scroll');
    this.scroller.append(tb);
    parts.push(this.scroller);
    if (count > TABLE_MAX) parts.push(el('p', 'plot-hint', 'More runs than fit here: choose one with the Runs button.'));
    else if (!list.length) parts.push(el('p', 'plot-hint', 'Nothing selected. Choose what to show above.'));
    else if (!cur.length) parts.push(el('p', 'plot-hint', this.smith ? 'Tap a curve to read it.' : 'Tap or drag on the plot to read values. Pinch to zoom, double-tap to fit.'));
    this.side.replaceChildren(...parts);
    if (scroll) { this.scroller.scrollLeft = scroll[0]; this.scroller.scrollTop = scroll[1]; }
  }

  // Set a cursor by number, or send it to a peak.
  editor() {
    const i = this.editing, { chart, d } = this;
    if (this.ed && this.ed.i === i) { if (document.activeElement !== this.ed.input) this.ed.input.value = this.fx(chart.cursors[i].x); return this.ed.root; }
    const root = el('form', 'plot-edit'), input = el('input');
    input.type = 'text'; input.value = this.fx(chart.cursors[i].x);
    input.autocapitalize = 'off'; input.autocomplete = 'off'; input.spellcheck = false;
    input.setAttribute('aria-label', `Position of ${this.names[i]}`);
    input.readOnly = !!d.x.time;
    input.addEventListener('focus', () => input.select());
    const go = () => {
      const v = parseSI(input.value, d.x.unit);
      if (Number.isNaN(v)) { this.ctx.toast(`Type a number, like ${d.x.unit === 'Hz' ? '2.45G' : d.x.unit === 's' ? '10u' : '1.5'}`); return; }
      const [a, b] = chart.bounds();
      if (v < a || v > b) this.ctx.toast(`The data goes from ${this.fx(a)} to ${this.fx(b)}`);
      chart.setCursor(i, v); chart.reveal(chart.cursors[i].x);
      input.blur();
    };
    root.addEventListener('submit', (e) => { e.preventDefault(); go(); });
    const seek = (dir) => () => {
      const list = this.smith ? this.smithTraces() : this.sel;
      const t = list.find((q) => q.key === chart.focus) || list[0];
      if (!t) return;
      const what = d.complex ? (this.smith || this.show.db ? 'db' : ['mag', 'delay', 'phase'].find((w) => this.show[w])) : 're';
      const y = this.curve(t, what);
      let best = NaN, at = -1;
      for (const r of chart.shownRuns()) { const [s, e] = chart.slice(r, 0); for (let k = s; k < e; k++) if (Number.isFinite(y[k]) && (at < 0 || (y[k] - best) * dir > 0)) { best = y[k]; at = k; } }
      if (at >= 0) chart.setCursor(i, d.xs[at]);
    };
    const many = this.sel.length > 1;
    const b1 = btn('', 'Max', seek(1)), b2 = btn('', 'Min', seek(-1));
    b1.title = `Highest point${many ? ' of the highlighted curve' : ''} in view`; b2.title = b1.title.replace('Highest', 'Lowest');
    const rm = btn('', 'Remove', () => { this.editing = null; this.ed = null; chart.removeCursor(i); });
    root.append(el('span', 'plot-chip', this.names[i]), input, b1, b2, rm);
    this.ed = { i, root, input };
    return root;
  }

  tip(tip, x) {
    const rows = [], { d, chart } = this;
    const runs = d.steps ? chart.shownRuns() : [0];
    if (runs.length * this.sel.length <= 24) {
      for (const t of this.sel) for (const r of runs) {
        const c = this.cell(t, r, x);
        if (!c) continue;
        const row = el('div'), key = el('i', 'plot-key');
        key.style.background = this.color(t, r);
        row.append(key, el('b', '', c.join('  ')), el('span', '', d.steps ? this.runName(r) : t.label));
        rows.push(row);
      }
    }
    tip.replaceChildren(el('div', 'plot-tip-x', this.fx(x)), ...rows);
  }

  // An operating point: one value per signal.
  async values() {
    const { d } = this;
    const search = el('input', 'plot-search');
    search.type = 'search'; search.placeholder = `Find among ${d.vars.length} values`;
    const box = el('div', 'plot-values');
    const all = [{ name: d.x.name, unit: d.x.unit, v: d.xs[0] }];
    for (let i = 0; i < Math.min(d.vars.length, 5000); i++) { const c = await d.column(i); all.push({ ...d.vars[i], v: c.re[0], im: c.im ? c.im[0] : null }); }
    this.opValues = all;
    const fill = () => {
      const q = search.value.trim().toLowerCase(), hit = all.filter((r) => r.name.toLowerCase().includes(q)), tb = el('table', 'plot-table'), b = tb.createTBody();
      for (const r of hit.slice(0, 1000)) { const tr = el('tr'); tr.append(el('td', 'plot-name', r.name), el('td', '', r.im ? `${fmt(r.v, r.unit, 5)} ${r.im < 0 ? '−' : '+'} j${fmt(Math.abs(r.im), r.unit, 5)}` : fmt(r.v, r.unit, 5))); b.append(tr); }
      box.replaceChildren(tb);
      if (hit.length > 1000) box.append(el('p', 'plot-hint', `${hit.length - 1000} more: type to narrow the list.`));
      if (!hit.length) box.append(el('p', 'plot-hint', 'No signal with that name.'));
    };
    search.addEventListener('input', fill);
    fill();
    this.side.replaceChildren(...(d.vars.length > 12 ? [search] : []), box);
  }

  // ---- pickers ------------------------------------------------------------
  sheet(title, fill) {
    if (this.closeSheet) this.closeSheet();
    const back = document.activeElement;
    const scrim = el('div', 'plot-scrim'), card = el('div', 'plot-pick'), head = el('div', 'plot-pick-head');
    card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', title);
    const close = () => { scrim.remove(); document.removeEventListener('keydown', key, true); this.closeSheet = null; if (back && back.isConnected) back.focus({ preventScroll: true }); };
    const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
    document.addEventListener('keydown', key, true);
    // Only a tap that began on the scrim closes: selecting in the search box may end there.
    let downOnScrim = false;
    scrim.addEventListener('pointerdown', (e) => { downOnScrim = e.target === scrim; });
    scrim.addEventListener('click', (e) => { if (e.target === scrim && downOnScrim) close(); });
    const done = btn('plot-done', 'Done', close);
    head.append(el('h3', '', title), done);
    card.append(head);
    scrim.append(card);
    this.root.append(scrim);
    this.closeSheet = close;
    fill(card, close);
    if (!card.contains(document.activeElement)) done.focus({ preventScroll: true });
  }
  option(text, on, onClick, { sub, color, role = 'option' } = {}) {
    const b = btn('plot-opt', '', onClick);
    b.setAttribute('role', role);
    b.setAttribute(role === 'option' ? 'aria-selected' : 'aria-checked', String(on));
    const key = el('i', 'plot-box');
    if (on && color) key.style.background = key.style.borderColor = color;
    b.append(key, el('span', '', text));
    if (sub) b.append(el('small', '', sub));
    return b;
  }
  pick() {
    const { d } = this;
    const title = d.source === 'touchstone' ? 'Parameters' : d.source === 'columns' ? 'Columns' : 'Signals';
    this.sheet(title, (card) => {
      const list = el('div', 'plot-list');
      list.setAttribute('role', 'group');
      let q = '';
      const fill = () => {
        const T = themeOf(this.root), top = list.scrollTop;
        const hits = d.vars.map((v, i) => ({ ...v, i })).filter((v) => v.name.toLowerCase().includes(q));
        const groups = new Map();
        for (const v of hits.slice(0, PICK_MAX)) { const g = d.source === 'spice' ? GROUP[v.unit] || 'Other' : ''; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(v); }
        const out = [];
        for (const [g, vs] of groups) {
          if (g && groups.size > 1) out.push(el('h4', '', g));
          const grid = el('div', d.source === 'touchstone' && d.ports > 1 ? 'plot-matrix' : 'plot-opts');
          if (d.source === 'touchstone') grid.style.setProperty('--n', String(Math.min(4, d.ports)));
          for (const v of vs) {
            const t = this.sel.find((s) => s.i === v.i);
            const port = d.portNames && d.ports > 1 ? d.portNames[Math.floor(v.i / d.ports)] : '';
            grid.append(this.option(v.name, !!t, async () => {
              if (t) this.remove(t.key);
              else if (this.sel.length >= SLOTS) { this.ctx.toast(`${SLOTS} curves at once is the most. Turn one off first.`); return; } else await this.add(v.i);
              if (this.dead) return;
              this.refresh(); fill();
            }, { role: 'checkbox', color: t && T.series[t.slot], sub: port || '' }));
          }
          out.push(grid);
        }
        if (hits.length > PICK_MAX) out.push(el('p', 'plot-hint', `${(hits.length - PICK_MAX).toLocaleString('en')} more: type to narrow the list.`));
        if (!hits.length) out.push(el('p', 'plot-hint', 'No signal with that name.'));
        list.replaceChildren(...out);
        list.scrollTop = top;
      };
      if (d.vars.length > 16) {
        const s = el('input', 'plot-search');
        s.type = 'search'; s.placeholder = `Find among ${d.vars.length.toLocaleString('en')}`; s.setAttribute('aria-label', 'Find a signal');
        s.autocapitalize = 'off'; s.autocomplete = 'off'; s.spellcheck = false;
        s.addEventListener('input', () => { q = s.value.trim().toLowerCase(); fill(); });
        card.append(s);
      }
      card.append(list);
      fill();
    });
  }
  pickRun() {
    const { d, chart } = this;
    this.sheet('Runs', (card, close) => {
      const list = el('div', 'plot-list plot-opts');
      const go = (r) => { chart.run = r; chart.render(); close(); this.refresh(); };
      list.append(this.option(`All ${d.runs.length} runs`, chart.run < 0, () => go(-1)));
      d.runs.slice(0, 1000).forEach((_, r) => list.append(this.option(this.runName(r), chart.run === r, () => go(r))));
      card.append(list);
    });
  }
  pickPlot() {
    this.sheet('Analyses', (card, close) => {
      const list = el('div', 'plot-list plot-opts');
      this.datasets.forEach((d, i) => list.append(this.option(d.title || `Analysis ${i + 1}`, i === this.pi, async () => {
        close();
        if (i === this.pi) return;
        this.pi = i; this.sel = []; this.smith = false; this.editing = null;
        this.side.replaceChildren();
        await this.load();
      }, { sub: d.n === 1 ? 'values' : `${d.n.toLocaleString('en')} points` })));
      card.append(list);
    });
  }

  // ---- for the host -------------------------------------------------------
  state() {
    const { chart } = this;
    return {
      plot: this.pi, sel: this.sel.map((t) => t.label), show: { ...this.show }, smith: this.smith, unwrap: this.unwrap, logY: this.logY,
      view: chart && { x: chart.xr, y: chart.yr, logX: chart.logX, run: chart.run, focus: chart.focus, cursors: chart.cursors.map((c) => c.x), active: chart.active },
    };
  }
  context() {
    const { d, chart } = this;
    if (this.op) return `${d.title}, ${d.vars.length} values`;
    const names = this.sel.map((t) => t.label).join(', ');
    const what = this.smith ? 'Smith chart' : d.complex ? ['db', 'mag', 'phase', 'delay'].filter((w) => this.show[w]).map((w) => ({ db: 'dB', mag: 'magnitude', phase: 'phase', delay: 'group delay' }[w])).join(' and ') : 'plot';
    const out = [`${d.title && d.source === 'spice' ? `${d.title}, ` : ''}${what} of ${names || 'nothing'}`];
    if (!this.smith) { const [a, b] = chart.range(); out.push(`${d.x.name} ${this.fx(a)} to ${this.fx(b)}`); }
    if (d.steps) out.push(chart.run >= 0 ? this.runName(chart.run) : `${d.runs.length} runs`);
    const run = Math.max(0, chart.run);
    chart.cursors.slice(0, 2).forEach((c, i) => {
      const t = this.sel.find((q) => q.key === chart.focus) || (this.smith ? this.smithTraces() : this.sel)[0];
      const v = t && this.cell(t, run, c.x);
      out.push(`${d.source === 'touchstone' ? 'marker' : 'cursor'} ${this.names[i]} at ${this.fx(c.x)}${v ? `: ${t.label} = ${v.join(', ')}` : ''}`);
    });
    return out.join('; ');
  }
  // The chart with its legend and readings, so the picture stands on its own.
  async snapshot() {
    if (this.op) return this.pictureOfValues();
    this.fillTable();
    const src = this.smith ? this.sm : this.chart;
    src.paint();
    const c = src.canvas, k = this.chart.dpr, T = themeOf(this.root), px = T.px + 1, lh = Math.round(px * 1.7);
    const { chart } = this, list = this.smith ? this.smithTraces() : this.sel, runs = this.d.steps ? chart.shownRuns() : [0];
    const m = document.createElement('canvas').getContext('2d');
    m.font = `${px}px ${T.font}`;
    const w = c.width / k, h = c.height / k;
    // A line per curve; its readings beside the name when they fit, else below.
    const lines = [];
    if (chart.cursors.length) lines.push(['', '', chart.cursors.map((q, i) => `${this.names[i]} = ${this.fx(q.x)}`).join('   ')]);
    for (const t of list) for (const r of runs) {
      if (lines.length >= 40) break;
      const name = `${t.label}${this.d.steps ? ` · ${this.runName(r)}` : ''}`, color = this.color(t, r);
      const parts = chart.cursors.map((q, i) => { const v = this.cell(t, r, q.x); return `${this.names[i]}: ${v ? v.join('  ') : '–'}`; });
      const one = parts.join('    ');
      if (m.measureText(name + one).width + 64 < w) lines.push([color, name, one]);
      else { lines.push([color, name, '']); for (const s of parts) lines.push(['', '', s]); }
    }
    const o = document.createElement('canvas');
    o.width = c.width; o.height = Math.round((h + lines.length * lh + 12) * k);
    const g = o.getContext('2d');
    g.fillStyle = T.bg; g.fillRect(0, 0, o.width, o.height);
    g.drawImage(c, 0, 0);
    g.setTransform(k, 0, 0, k, 0, 0);
    g.font = m.font; g.textBaseline = 'middle';
    lines.forEach(([color, name, val], i) => {
      const y = h + (i + 0.5) * lh + 2;
      if (color) { g.fillStyle = color; g.fillRect(12, y - 1.5, 16, 3); }
      g.fillStyle = T.text;
      if (name) g.fillText(name, 36, y, w - 48);
      if (val) g.fillText(val, 36 + (name ? g.measureText(name).width + 16 : 0), y, w - 48);
    });
    return toBlob(o);
  }
  pictureOfValues() {
    const T = themeOf(this.root), k = 2, lh = 22, w = 420, list = this.opValues.slice(0, 60), o = document.createElement('canvas');
    o.width = w * k; o.height = (list.length * lh + 20) * k;
    const g = o.getContext('2d');
    g.scale(k, k); g.fillStyle = T.bg; g.fillRect(0, 0, w, o.height); g.font = `13px ${T.font}`; g.textBaseline = 'middle'; g.fillStyle = T.text;
    list.forEach((r, i) => { const y = 10 + (i + 0.5) * lh; g.textAlign = 'left'; g.fillText(r.name, 14, y, w * 0.6); g.textAlign = 'right'; g.fillText(fmt(r.v, r.unit, 5), w - 14, y); });
    return toBlob(o);
  }
  dispose() {
    this.dead = true;
    if (this.closeSheet) this.closeSheet();
    if (this.tableRaf) cancelAnimationFrame(this.tableRaf);
    if (this.offTheme) this.offTheme();
    if (this.chart) this.chart.dispose();
    if (this.sm) this.sm.dispose();
    this.root.remove();
  }
  handle(also = () => {}) {
    return { dispose: () => { this.dispose(); also(); }, state: () => this.state(), context: () => this.context(), snapshot: () => this.snapshot() };
  }
}

function toBlob(c) { return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('No picture'))), 'image/png')); }

// What a point on the Smith chart means: the impedance, then how well matched.
function smithLines(re, im, z0) {
  const den = (1 - re) ** 2 + im ** 2, m = Math.hypot(re, im);
  const r = (z0 * (1 - re * re - im * im)) / den, x = (z0 * 2 * im) / den;
  const near0 = (v) => (Math.abs(v) < z0 * 1e-5 ? 0 : v);
  const z = den < 1e-12 ? '∞ Ω' : `${fmt(near0(r), '', 4)} ${x < 0 ? '−' : '+'} j${fmt(near0(Math.abs(x)), '', 4)} Ω`;
  return [z, `${fmt(20 * Math.log10(m), 'dB', 3)} · VSWR ${m < 1 ? fmt((1 + m) / (1 - m), '', 3) : '∞'}`];
}
