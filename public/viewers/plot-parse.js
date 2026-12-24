// Reading measured and simulated curves: Touchstone (.s1p–.s4p) and SPICE raw
// files (LTspice, ngspice, Xyce). Pure: bytes or text in, typed arrays out, no
// DOM, so it runs in the worker (plot-worker.js) and in the unit tests.
//
// Both formats end up as the same thing, a "plot":
//   { title, x: { name, type }, n, complex, vars: [{ name, type }],
//     runs: [[start, end), …],          one per .step / nested sweep
//     column(i) -> { re, im } }         im only for complex data
// A file has one or more plots (ngspice appends one per analysis).

export class PlotError extends Error {}

// ---- Touchstone ------------------------------------------------------------

const FREQ = { hz: 1, khz: 1e3, mhz: 1e6, ghz: 1e9, thz: 1e12 };
const MAX_PORTS = 64;

// -> { ports, kind: 'S'|'Y'|'Z'|'H'|'G', z0: [per port], freq, re[], im[]
//      (one array per parameter, row-major: [0]=11 [1]=12 …), names,
//      portNames, noise: [[f, …]], notes }
export function parseTouchstone(text, { ports = 0 } = {}) {
  const lines = String(text).split(/\r\n|\r|\n/);
  const out = { version: 1, ports, kind: 'S', unit: 'GHz', format: 'MA', z0: null, order: '21_12', matrix: 'full', portNames: [], notes: [], noise: [] };
  let sawOption = false, expected = 0, section = 'net', wantRef = 0, mixed = false;
  let nums = new Float64Array(4096), len = 0;
  let noise = [];
  let lastF = -Infinity, rowStart = true, noiseMode = false;
  const push = (v) => {
    if (len === nums.length) { const b = new Float64Array(len * 2); b.set(nums); nums = b; }
    nums[len++] = v;
  };
  const refs = [];

  for (let li = 0; li < lines.length; li++) {
    let line = lines[li];
    const bang = line.indexOf('!');
    if (bang >= 0) {
      const m = /^!\s*Port\s*\[(\d+)\]\s*=\s*(.+?)\s*$/i.exec(line.slice(bang));
      if (m && +m[1] >= 1 && +m[1] <= MAX_PORTS) out.portNames[+m[1] - 1] = m[2].slice(0, 60);
      line = line.slice(0, bang);
    }
    line = line.trim();
    if (!line) continue;
    if (line[0] === '#') {
      if (sawOption) continue; // only the first one counts
      sawOption = true;
      const t = line.slice(1).trim().split(/\s+/);
      for (let i = 0; i < t.length; i++) {
        const k = t[i].toLowerCase();
        if (FREQ[k]) out.unit = t[i];
        else if (/^[syzhg]$/.test(k)) out.kind = k.toUpperCase();
        else if (/^(db|ma|ri)$/.test(k)) out.format = k.toUpperCase();
        else if (k === 'r') { const r = t.slice(i + 1).map(Number).filter(Number.isFinite); if (r.length) out.z0 = r; break; }
      }
      continue;
    }
    if (line[0] === '[') {
      const m = /^\[([^\]]+)\]\s*(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1].toLowerCase().replace(/\s+/g, ' ').trim(), val = m[2].trim();
      if (key === 'version') out.version = parseFloat(val) >= 2 ? 2 : 1;
      else if (key === 'number of ports') out.ports = parseInt(val, 10) || out.ports;
      else if (key === 'number of frequencies') expected = parseInt(val, 10) || 0;
      else if (key === 'two-port data order' || key === 'two-port order') out.order = /12_21/.test(val) ? '12_21' : '21_12';
      else if (key === 'matrix format') out.matrix = val.toLowerCase();
      else if (key === 'mixed-mode order') mixed = true;
      else if (key === 'reference') { wantRef = 1; for (const v of val.split(/\s+/)) if (v) refs.push(Number(v)); } else if (key === 'network data') section = 'net';
      else if (key === 'noise data') section = 'noise';
      else if (key === 'begin information') section = 'info';
      else if (key === 'end information') section = 'net';
      else if (key === 'end') break;
      if (key !== 'reference') wantRef = 0;
      continue;
    }
    if (section === 'info') continue;
    const tok = line.split(/[\s,]+/);
    if (wantRef && refs.length < out.ports) { for (const v of tok) refs.push(Number(v)); continue; }
    const row = tok.map(Number);
    if (row.some((v) => !Number.isFinite(v))) {
      if (!len) throw new PlotError(`Line ${li + 1} is not Touchstone data: “${line.slice(0, 60)}”`);
      out.notes.push(`line ${li + 1} is not a number and was skipped`);
      continue;
    }
    if (section === 'noise') { noise.push(row); continue; }
    // Version 1 two-ports may end with a noise table: five numbers a row, and
    // its first frequency is lower than the last one of the network data.
    if (out.ports === 2 && out.version === 1 && rowStart && len && (noiseMode || (row.length === 5 && row[0] <= lastF))) {
      noiseMode = true;
      noise.push(row);
      continue;
    }
    for (const v of row) push(v);
    if (out.ports === 2) { rowStart = len % 9 === 0; if (rowStart) lastF = nums[len - 9]; }
  }

  if (!len) throw new PlotError('No data: this Touchstone file has a header but no frequency points.');
  if (!out.ports) throw new PlotError('Cannot tell how many ports this file has.');
  const p = out.ports;
  if (p < 1 || p > MAX_PORTS) throw new PlotError(`${p} ports is more than this viewer reads.`);
  const tri = out.version === 2 && /^(lower|upper)/.test(out.matrix);
  const cells = tri ? (p * (p + 1)) / 2 : p * p;
  const stride = 1 + 2 * cells;
  let n = Math.floor(len / stride);
  if (!n) throw new PlotError(`The data does not fit a ${p}-port file: ${len} numbers, ${stride} needed per frequency.`);
  if (len % stride) out.notes.push('the last point is incomplete');
  if (expected && expected < n) n = expected;
  if (expected > n) out.notes.push(`${n} of ${expected} points are in the file`);
  if (mixed) out.notes.push('mixed-mode parameters are shown in file order');

  const scale = FREQ[out.unit.toLowerCase()];
  const given = refs.length ? refs : out.z0;
  out.z0 = Array.from({ length: p }, (_, i) => {
    const r = given ? (given[i] !== undefined ? given[i] : given[0]) : 50;
    return Number.isFinite(r) && r > 0 ? r : 50;
  });
  out.unit = undefined;
  out.n = n;
  out.freq = new Float64Array(n);
  out.re = Array.from({ length: p * p }, () => new Float64Array(n));
  out.im = Array.from({ length: p * p }, () => new Float64Array(n));
  // Where the k-th pair of a frequency goes.
  const where = [];
  if (tri) {
    const lower = out.matrix.startsWith('lower');
    for (let r = 0; r < p; r++) for (let c = lower ? 0 : r; c < (lower ? r + 1 : p); c++) where.push([r, c]);
  } else {
    for (let r = 0; r < p; r++) for (let c = 0; c < p; c++) where.push(p === 2 && out.order === '21_12' ? [c, r] : [r, c]);
  }
  // Version 1 stores Y, Z, H and G divided by the reference; undo that.
  const norm = (r, c) => {
    if (out.version === 2) return 1;
    const R = out.z0[0];
    switch (out.kind) {
      case 'Z': return R;
      case 'Y': return 1 / R;
      case 'H': return r === 0 && c === 0 ? R : r === 1 && c === 1 ? 1 / R : 1;
      case 'G': return r === 0 && c === 0 ? 1 / R : r === 1 && c === 1 ? R : 1;
      default: return 1;
    }
  };
  const D = Math.PI / 180;
  for (let k = 0; k < cells; k++) {
    const [r, c] = where[k];
    const f = norm(r, c);
    const re = out.re[r * p + c], im = out.im[r * p + c];
    for (let i = 0; i < n; i++) {
      const a = nums[i * stride + 1 + 2 * k], b = nums[i * stride + 2 + 2 * k];
      if (out.format === 'RI') { re[i] = a * f; im[i] = b * f; } else {
        const m = (out.format === 'DB' ? 10 ** (a / 20) : a) * f;
        re[i] = m * Math.cos(b * D);
        im[i] = m * Math.sin(b * D);
      }
    }
    if (tri && r !== c) { out.re[c * p + r].set(re); out.im[c * p + r].set(im); }
  }
  for (let i = 0; i < n; i++) out.freq[i] = nums[i * stride] * scale;
  const sep = p > 9 ? ',' : '';
  out.names = [];
  for (let r = 1; r <= p; r++) for (let c = 1; c <= p; c++) out.names.push(`${out.kind}${r}${sep}${c}`);
  out.noise = noise.filter((r) => r.length >= 5).map((r) => [r[0] * scale, r[1], r[2], r[3], r[4]]);
  return out;
}

export function touchstonePlot(t) {
  const units = { S: 'ratio', Z: 'impedance', Y: 'admittance', H: 'other', G: 'other' };
  return {
    title: '', source: 'touchstone', x: { name: 'Frequency', type: 'frequency' }, n: t.n, complex: true,
    vars: t.names.map((name) => ({ name, type: units[t.kind] })), runs: [[0, t.n]], steps: false, sorted: true,
    z0: t.z0, kind: t.kind, ports: t.ports, portNames: t.portNames, noise: t.noise, notes: t.notes,
    xs: () => t.freq, column: (i) => ({ re: t.re[i], im: t.im[i] }),
  };
}

// ---- SPICE raw -------------------------------------------------------------

const MAX_VARS = 200000;
const MAX_RUNS = 5000;

// Header encoding at `pos`, or null when no raw header starts there. LTspice
// XVII and later write the header (not the binary data) in UTF-16.
function headerAt(b, pos) {
  let p = pos;
  while (p < b.length && (b[p] === 10 || b[p] === 13 || b[p] === 32 || b[p] === 0)) p++;
  if (b[p] === 0xff && b[p + 1] === 0xfe) p += 2;
  if (b[p] === 0xef && b[p + 1] === 0xbb && b[p + 2] === 0xbf) p += 3;
  const wide = b[p + 1] === 0;
  const step = wide ? 2 : 1;
  const is = (s) => { for (let i = 0; i < s.length; i++) if ((b[p + i * step] | 32) !== (s.charCodeAt(i) | 32) || (wide && b[p + i * step + 1] !== 0)) return false; return true; };
  return is('title:') || is('plotname:') || is('date:') ? { pos: p, wide } : null;
}

export function looksLikeRaw(bytes) { return !!headerAt(bytes, 0); }

function readHeader(b, at) {
  const { wide } = at;
  const step = wide ? 2 : 1;
  const dec = new TextDecoder(wide ? 'utf-16le' : 'utf-8');
  let pos = at.pos;
  const h = { fields: {}, vars: [], wide, options: [] };
  let inVars = false, want = 0;
  for (;;) {
    let e = pos;
    while (e < b.length && !(b[e] === 10 && (!wide || b[e + 1] === 0))) e += step;
    if (e >= b.length) throw new PlotError('The file ends inside its header: the simulation may still be starting.');
    const line = dec.decode(b.subarray(pos, e)).replace(/\r$/, '');
    pos = e + step;
    if (inVars && h.vars.length < want) {
      const tabs = line.trim().split('\t');
      const m = tabs.length >= 3 ? tabs : /^\s*(\d+)\s+(\S+)\s+(\S+)/.exec(line)?.slice(1);
      if (!m) throw new PlotError('The variable list in this raw file is damaged.');
      h.vars.push({ name: m[1].trim(), type: (m[2].trim().split(/\s+/)[0] || '').toLowerCase() });
      continue;
    }
    inVars = false;
    const m = /^\s*([A-Za-z][A-Za-z. ]*?)\s*:\s*(.*)$/.exec(line);
    if (!m) { if (line.trim()) throw new PlotError('The header of this raw file is damaged.'); continue; }
    const key = m[1].toLowerCase();
    if (key === 'binary' || key === 'values') { h.ascii = key === 'values'; h.dataAt = pos; break; }
    if (key === 'variables') {
      want = parseInt(h.fields['no. variables'], 10);
      if (!(want > 0) || want > MAX_VARS) throw new PlotError('The number of variables in this raw file makes no sense.');
      inVars = true;
    } else if (key === 'option' || key === 'command') h.options.push(m[2]);
    else h.fields[key] = m[2].trim();
  }
  if (!h.vars.length) throw new PlotError('This raw file lists no variables.');
  return h;
}

// Parse a whole file. Columns are read on demand from `buf`, so a file with
// hundreds of signals costs memory only for the ones looked at.
export function parseRaw(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const plots = [];
  let pos = 0;
  for (let at = headerAt(b, 0); at && plots.length < 200; at = headerAt(b, pos)) {
    let h;
    try { h = readHeader(b, at); } catch (e) { if (!plots.length) throw e; plots[plots.length - 1].notes.push('a later analysis is incomplete'); break; }
    const { plot, end } = h.ascii ? readAscii(b, h) : readBinary(b, view, h);
    if (plot.n) plots.push(plot);
    if (end <= pos) break;
    pos = end;
  }
  if (!plots.length) throw new PlotError('No data points yet: the simulation may still be running.');
  return joinRepeats(plots);
}

// ngspice has no .step: a loop in its script appends the same analysis again
// for every value. Shown as the runs of one plot, as LTspice would have it.
function joinRepeats(plots) {
  // A vector named after the swept value ("write … 10k") differs in name only.
  const value = (v) => /^[-+\d.]+(e[-+]?\d+)?[a-z]{0,3}$/i.test(v.name);
  const sign = (p) => JSON.stringify([p.title, p.complex, p.x, p.vars.map((v) => [value(v) ? '#' : v.name, v.type])]);
  const out = [];
  for (let i = 0; i < plots.length;) {
    const p = plots[i], same = [p], id = sign(p);
    while (i + same.length < plots.length && sign(plots[i + same.length]) === id) same.push(plots[i + same.length]);
    i += same.length;
    if (same.length < 2 || same.some((q) => q.n < 2 || q.runs.length > 1)) { out.push(...same); continue; }
    const n = same.reduce((a, q) => a + q.n, 0);
    const join = (parts) => {
      if (!parts[0]) return null;
      const o = new parts[0].constructor(n);
      let at = 0;
      for (const a of parts) { o.set(a, at); at += a.length; }
      return o;
    };
    const xs = join(same.map((q) => q.xs()));
    let at = 0;
    const runs = same.map((q) => { const r = [at, at + q.n]; at += q.n; return r; });
    const k = p.vars.findIndex(value);
    const runNames = k >= 0 && new Set(same.map((q) => q.vars[k].name)).size === same.length ? same.map((q) => q.vars[k].name) : null;
    out.push({
      ...p, n, runs, runNames, steps: true, sorted: same.every((q) => q.sorted), notes: same.flatMap((q) => q.notes), xs: () => xs,
      column: (k) => { const c = same.map((q) => q.column(k)); return { re: join(c.map((a) => a.re)), im: join(c.map((a) => a.im)) }; },
    });
  }
  return out;
}

function basePlot(h) {
  const flags = (h.fields.flags || '').toLowerCase().split(/\s+/);
  return {
    source: 'spice', title: (h.fields.plotname || '').slice(0, 200), circuit: (h.fields.title || '').slice(0, 300),
    complex: flags.includes('complex'), log: flags.includes('log'), stepped: flags.includes('stepped'), flags, notes: [],
    vars: h.vars.slice(1), x: { ...h.vars[0] },
  };
}
const points = (h) => { const n = parseInt(h.fields['no. points'], 10); return n > 0 ? n : 0; };

function finish(plot, xs) {
  const time = plot.x.type === 'time' || plot.x.name.toLowerCase() === 'time';
  if (time) for (let i = 0; i < xs.length; i++) if (xs[i] < 0) xs[i] = -xs[i]; // LTspice marks compressed points with a minus sign
  if (time && plot.offset) for (let i = 0; i < xs.length; i++) xs[i] += plot.offset;
  plot.xs = () => xs;
  Object.assign(plot, findRuns(xs, { time, stepped: plot.stepped }));
}

// The stretches over which x moves one way, as [start, end) pairs.
//   steps   x jumped back to begin again (LTspice .step, nested DC sweeps):
//           each stretch is a run of its own
//   sorted  false for a wandering x (a parametric plot), left in one piece
// A sweep that turns round (up, then down) is one curve: its stretches share
// the point where it turned.
export function findRuns(xs, { time = false, stepped = false } = {}) {
  const n = xs.length;
  const runs = [];
  let s = 0, dir = time ? 1 : 0, before = 0, steps = false, turns = false;
  for (let i = 1; i < n; i++) {
    const d = xs[i] - xs[i - 1];
    if (d === 0 && stepped && !time) { // a step of a single point
      runs.push([s, i]); s = i; dir = 0; steps = true;
      if (runs.length > MAX_RUNS) return { runs: [[0, n]], steps: false, sorted: false };
      continue;
    }
    if (d === 0 || Number.isNaN(d)) continue;
    if (dir && Math.sign(d) !== dir) {
      const again = xs[i] === xs[s] && Math.abs(d) > before * 1.5; // straight back to where it began
      const turn = !time && !stepped && !again && Math.abs(d) <= before * 3;
      runs.push([s, i]);
      s = turn ? i - 1 : i;
      if (turn) turns = true; else steps = true;
      dir = time ? 1 : turn ? Math.sign(d) : 0;
      if (runs.length > MAX_RUNS) return { runs: [[0, n]], steps: false, sorted: false };
    } else if (!dir) dir = Math.sign(d);
    before = Math.abs(d);
  }
  runs.push([s, n]);
  if ((runs.length > 4 && n / runs.length < 4) || (steps && turns)) return { runs: [[0, n]], steps: false, sorted: false };
  return { runs, steps: steps && runs.length > 1, sorted: true };
}

function readBinary(b, view, h) {
  const plot = basePlot(h);
  const nv = h.vars.length;
  const room = b.length - h.dataAt;
  const asked = points(h);
  const all64 = 8 * nv, mixed = 8 + 4 * (nv - 1), cplx = 16 * nv;
  // Real data comes in two layouts: ngspice and Xyce write doubles; LTspice
  // writes a double for x and floats for the rest, unless told "double".
  let size;
  if (plot.complex) size = cplx;
  else if (plot.flags.includes('double') || nv === 1) size = all64;
  else if (asked && room === asked * all64) size = all64;
  else if (asked && room === asked * mixed) size = mixed;
  else if (asked && headerAt(b, h.dataAt + asked * all64) && room > asked * all64) size = all64;
  else size = h.wide || /ltspice|linear technology/i.test(h.options.join(' ')) || plot.flags.includes('forward') ? mixed : all64;
  const have = Math.floor(room / size);
  // ngspice writes the count last, so a running simulation says 0.
  const n = asked ? Math.min(asked, have) : have;
  if (asked > have) plot.notes.push(`${have.toLocaleString('en')} of ${asked.toLocaleString('en')} points are in the file`);
  plot.n = n;
  plot.offset = parseFloat(h.fields.offset) || 0;
  const fast = plot.flags.includes('fastaccess'); // LTspice "fast access": one variable after the other
  const start = h.dataAt;
  const wide = size === mixed && !plot.complex && size !== all64;
  const read = (v) => {
    const f32 = wide && v > 0;
    const width = plot.complex ? 16 : f32 ? 4 : 8;
    const inRow = plot.complex ? 16 * v : wide ? (v ? 8 + 4 * (v - 1) : 0) : 8 * v;
    const first = fast ? start + inRow * n : start + inRow;
    const step = fast ? width : size;
    const re = f32 ? new Float32Array(n) : new Float64Array(n);
    const im = plot.complex ? new Float64Array(n) : null;
    for (let i = 0, o = first; i < n; i++, o += step) {
      re[i] = f32 ? view.getFloat32(o, true) : view.getFloat64(o, true);
      if (im) im[i] = view.getFloat64(o + 8, true);
    }
    return { re, im };
  };
  finish(plot, read(0).re);
  plot.column = (i) => read(i + 1);
  return { plot, end: start + n * size };
}

function readAscii(b, h) {
  const plot = basePlot(h);
  const nv = h.vars.length;
  const step = h.wide ? 2 : 1;
  const asked = points(h);
  let cap = Math.max(16, Math.min(asked || 1024, Math.floor((b.length - h.dataAt) / nv) + 1));
  let re = new Float64Array(cap * nv), im = plot.complex ? new Float64Array(cap * nv) : null;
  let p = h.dataAt, n = 0, end = p;
  const grow = () => {
    cap *= 2;
    const a = new Float64Array(cap * nv); a.set(re); re = a;
    if (im) { const c = new Float64Array(cap * nv); c.set(im); im = c; }
  };
  // The next run of non-blank characters, or '' at the end.
  const token = () => {
    while (p < b.length && b[p] <= 32) p += step;
    let s = '';
    while (p < b.length && b[p] > 32) { s += String.fromCharCode(b[p]); p += step; if (s.length > 80) break; }
    return s;
  };
  rows: while (!asked || n < asked) {
    const idx = token();
    if (!/^\d+$/.test(idx)) break;
    if (n === cap) grow();
    for (let v = 0; v < nv; v++) {
      let t = token();
      if (im && t.endsWith(',')) t += token(); // Xyce: "1.0, 0.0"
      const comma = t.indexOf(',');
      const a = parseFloat(t);
      if (t === '' || (Number.isNaN(a) && !/nan/i.test(t))) { plot.notes.push('the last point is incomplete'); break rows; }
      re[n * nv + v] = a;
      if (im) im[n * nv + v] = comma > 0 ? parseFloat(t.slice(comma + 1)) : 0;
    }
    n++;
    end = p;
  }
  if (asked > n) plot.notes.push(`${n.toLocaleString('en')} of ${asked.toLocaleString('en')} points are in the file`);
  plot.n = n;
  plot.offset = parseFloat(h.fields.offset) || 0;
  const read = (v) => {
    const r = new Float64Array(n), q = im ? new Float64Array(n) : null;
    for (let i = 0; i < n; i++) { r[i] = re[i * nv + v]; if (q) q[i] = im[i * nv + v]; }
    return { re: r, im: q };
  };
  finish(plot, read(0).re);
  plot.column = (i) => read(i + 1);
  return { plot, end: Math.max(end, h.dataAt + 1) };
}

// "param=value" of each run, from the .log LTspice writes next to the raw file
// (".step vin=5 r=1k"). -> array of strings, possibly empty.
export function parseStepLog(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const wide = (b[0] === 0xff && b[1] === 0xfe) || (b.length > 3 && b[1] === 0 && b[3] === 0);
  const text = new TextDecoder(wide ? 'utf-16le' : 'utf-8').decode(b.subarray(0, 4e6));
  const out = [];
  for (const m of text.matchAll(/^\s*\.step\s+(.+?)\s*$/gim)) out.push(m[1].slice(0, 80));
  return out;
}

// ---- curves derived from complex data --------------------------------------

export function magnitude(re, im) {
  const o = new Float64Array(re.length);
  for (let i = 0; i < o.length; i++) o[i] = im ? Math.hypot(re[i], im[i]) : Math.abs(re[i]);
  return o;
}
export function decibels(re, im) {
  const o = magnitude(re, im);
  for (let i = 0; i < o.length; i++) o[i] = o[i] > 0 ? 20 * Math.log10(o[i]) : NaN;
  return o;
}
// Degrees, -180..180, or continuous within each run.
export function phase(re, im, runs = null) {
  const n = re.length, o = new Float64Array(n);
  for (let i = 0; i < n; i++) o[i] = (Math.atan2(im ? im[i] : 0, re[i]) * 180) / Math.PI;
  if (runs) {
    for (const [s, e] of runs) {
      let turn = 0, last = o[s];
      for (let i = s + 1; i < e; i++) {
        const v = o[i];
        if (v - last > 180) turn -= 360; else if (v - last < -180) turn += 360;
        last = v;
        o[i] = v + turn;
      }
    }
  }
  return o;
}
// -dφ/dω in seconds, central differences inside each run.
export function groupDelay(freq, re, im, runs) {
  const ph = phase(re, im, runs), o = new Float64Array(freq.length).fill(NaN);
  for (const [s, e] of runs) {
    for (let i = s; i < e; i++) {
      const a = Math.max(s, i - 1), b = Math.min(e - 1, i + 1);
      const df = freq[b] - freq[a];
      if (df) o[i] = -(ph[b] - ph[a]) / 360 / df;
    }
  }
  return o;
}
