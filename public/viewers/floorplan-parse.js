// Where a design's cells ended up on the FPGA -> rectangles, colours, paths.
// Pure: runs in floorplan-worker.js and in the tests.
//
// Three sources:
//   nextpnr   the netlist it writes after place and route (--write), with the
//             place of every cell in an attribute; the slowest paths are in
//             the report beside it (--report)
//   Vivado    the text file scripts/vivado-floorplan.tcl writes
//   Quartus   the same form, from scripts/quartus-floorplan.tcl
//
// The picture is in tiles, y up. A cell is a rectangle inside its tile.

export const MAX_FILE = 100e6;
// The order is the order of the colours; the last one is everything else.
export const KINDS = ['Logic', 'Registers', 'Memory', 'DSP', 'I/O', 'Clocking', 'Other'];
const [LOGIC, REG, MEM, DSP, IO, CLK, OTHER] = KINDS.keys();
export const BLOCK_COLORS = 8; // blocks with a colour of their own
const MAX_PATHS = 200, MAX_HOPS = 2000, MAX_SHOWN = 200;

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const entries = (v) => (isObj(v) ? Object.entries(v) : []);
const finite = (v) => (Number.isFinite(+v) && String(v).trim() !== '' ? +v : null);
const natural = new Intl.Collator('en', { numeric: true }).compare;

// ---- What a cell is, by the name of its type ----
export function kindOf(type) {
  const t = String(type).toUpperCase();
  if (/^RAM(S|D|\d+X\d+)|^SRL|^RAMW|TRELLIS_RAMW|^RAM16S/.test(t)) return LOGIC; // memory made of LUTs
  if (/DSP|MAC16|^MULT|ALU54|PADD\d|PREADD/.test(t)) return DSP;
  if (/^RAMB|^URAM|^FIFO|BSRAM|_RAM$|SPRAM|SPRAM|^DP\d+K|^PDP|^(DPX?9?B?|SDPX?9?B?|SPX?9?|PROMX?9?)$|EBR|OXIDE_EBR|LRAM/.test(t)) return MEM;
  if (/^BUF[GHRMI]|^SB_GB|_GB$|PLL|MMCM|DCC|DCS|DCMA|OSC|CLKDIV|^GSR|DQCE|DHCEN|ECLK/.test(t)) return CLK;
  if (/^[IO]?O?BUFT?(DS|E)?|IOBUF|TRELLIS_IO|SB_IO|SB_RGBA|^IOB|IOLOGIC|^[IO](DDR|SERDES|DELAY)|SEIO|DIFFIO|PIO/.test(t)) return IO;
  if (/^FD[A-Z]{0,3}\d?|^LD[CP]?E?|FF|LATCH|REGISTER/.test(t)) return REG;
  if (/LUT|COMB|CARRY|CCU2|^ALU|^MUX|^LC$|_LC$/.test(t)) return LOGIC;
  return OTHER;
}

// ---- Where in its tile ----
// -> [x0, y0, x1, y1] of the unit square, y up; null: not a name known here.
const letter = (c) => c.charCodeAt(0) - 65;
const cellAt = (col, cols, row, rows, tall = 1) => [col / cols, row / rows, (col + 1) / cols, (row + tall) / rows];
export function slot(bel, down) {
  const b = bel.toUpperCase();
  let m;
  const up = (row, rows) => (down ? rows - 1 - row : row);
  if ((m = /^LC(\d)$/.exec(b)) && m[1] < 8) return cellAt(0, 1, up(+m[1], 8), 8);
  // Lattice: four slices of two LUTs and two registers.
  if ((m = /^SLICE([A-D])[._](?:(FF)|[A-Z]+)(\d)$/.exec(b)) && m[3] < 2) return cellAt((m[2] ? 2 : 0) + +m[3], 4, up(letter(m[1]), 4), 4);
  // Gowin: LUTs or adders, the multiplexers between them, registers.
  if ((m = /^(LUT|ALU|MUX|DFF)(\d)$/.exec(b)) && m[2] < 8) return cellAt({ LUT: 0, ALU: 0, MUX: 1, DFF: 2 }[m[1]], 3, up(+m[2], 8), 8);
  if ((m = /^(?:PIO|IOB)([A-H])$/.exec(b))) return cellAt(letter(m[1]) % 2, 2, up(letter(m[1]) >> 1, 2), letter(m[1]) > 3 ? 4 : 2);
  // iCE40 pins, and the global buffer that shares their tile.
  if ((m = /^IO(\d)$/.exec(b)) && m[1] < 2) return [m[1] / 2, 0, (+m[1] + 1) / 2, 0.7];
  if (b === 'GB') return [0, 0.72, 1, 1];
  // Xilinx slices, inside their half of the tile: LUTs, carry, registers.
  const big = /^SLICE[LM]?\.|^(?:SLICE\w*\.)?[E-H]\d?(LUT|FF)|CARRY8/.test(b) && /[E-H](\d?LUT|\d?FF|FF2)$|CARRY8$/.test(b);
  const rows = big ? 8 : 4, x = b.slice(b.lastIndexOf('.') + 1);
  if ((m = /^([A-H])([56])LUT$/.exec(x))) { const r = cellAt(0, 3, letter(m[1]), rows); if (m[2] === '5') r[0] = r[2] * 0.6; else r[2] *= 0.6; return r; }
  if ((m = /^([A-H])(5?)FF(2?)$/.exec(x))) { const r = cellAt(2, 3, letter(m[1]), rows); const mid = (r[0] + r[2]) / 2; if (m[2] || m[3]) r[0] = mid; else r[2] = mid; return r; }
  if (/^CARRY[48]$/.test(x)) return [1 / 3, 0, 2 / 3, 1];
  if ((m = /^F(7|8|9)(A|B)?MUX/.exec(x))) return [0.36, m[2] === 'B' ? 0.55 : 0.05, 0.64, m[2] === 'B' ? 0.95 : 0.45];
  return null;
}
// A name with no known place: a grid of all names of its kind in the design.
function gridSlots(names) {
  const cols = Math.ceil(Math.sqrt(names.length)), rows = Math.ceil(names.length / cols), at = new Map();
  names.sort(natural).forEach((n, i) => at.set(n, cellAt(i % cols, cols, rows - 1 - Math.floor(i / cols), rows)));
  return at;
}

// ---- nextpnr ----
// Sizes in tiles, for an outline of the whole chip. Others show the used part.
const SIZES = {
  ice40: { hx1k: [14, 18], lp1k: [14, 18], hx4k: [34, 34], lp4k: [34, 34], hx8k: [34, 34], lp8k: [34, 34], up5k: [26, 32] },
  ecp5: { lfe5u_12f: [73, 51], lfe5u_25f: [73, 51], lfe5um_25f: [73, 51], lfe5um5g_25f: [73, 51] },
};
// Is this parsed Yosys-style JSON a design with places?
export const isPlaced = (m) => entries(m && m.cells).some(([, c]) => isObj(c) && isObj(c.attributes) && typeof c.attributes.NEXTPNR_BEL === 'string');

const BEL = /^(?:.*?_)?X(\d+)\/?Y(\d+)(?:[/_.](.*))?$/;
export function parseNextpnr(j) {
  let name = '', m = null;
  for (const [n, x] of entries(j && j.modules)) if (isPlaced(x)) { name = n; m = x; break; }
  if (!m) throw new Error('No cell in this file has a place. nextpnr writes them after place and route.');
  const s = isObj(m.settings) ? m.settings : {}, text = (k) => (typeof s[k] === 'string' ? s[k].trim() : '');
  const arch = text('arch.name'), type = text('arch.type'), up = arch === 'ice40';
  const d = {
    tool: /nextpnr[-\w.+]*/i.test(j.creator) ? `nextpnr ${(/nextpnr-([\d.]+)/.exec(j.creator) || ['', ''])[1]}`.trim() : 'nextpnr',
    design: name.replace(/^\\/, ''), part: [arch === 'himbaechel' ? '' : arch, type, text('arch.package')].filter(Boolean).join(' '),
    unplaced: 0, cells: [], tiles: [], regions: [], size: (SIZES[arch] && SIZES[arch][type]) || null, up, separator: '.', wired: true, paths: [], notes: [],
  };
  const drivers = new Map(), loads = new Map(), nets = new Map();
  for (const [n, x] of entries(m.netnames)) if (isObj(x) && Array.isArray(x.bits)) for (const b of x.bits) if (!nets.has(b)) nets.set(b, x.bits.length > 1 ? `${n}[${x.bits.indexOf(b)}]` : n);
  for (const [n, c] of entries(m.cells)) {
    if (!isObj(c) || c.type === '$scopeinfo') continue;
    const at = isObj(c.attributes) && BEL.exec(String(c.attributes.NEXTPNR_BEL));
    if (!at) { d.unplaced++; continue; }
    const p = isObj(c.parameters) ? c.parameters : {}, on = (k) => /1/.test(String(p[k] || ''));
    let kind = kindOf(c.type), what = '';
    if (c.type === 'ICESTORM_LC') { // LUT, carry and register in one
      const lut = /[1]/.test(String(p.LUT_INIT || '')), parts = [lut && 'LUT', on('CARRY_ENABLE') && 'carry', on('DFF_ENABLE') && 'register'].filter(Boolean);
      what = parts.join(' + '); if (on('DFF_ENABLE')) kind = REG;
    }
    const y = +at[2], i = d.cells.length;
    let h = 1;
    if (up && kind === MEM && /RAM$/.test(c.type)) h = 2; else if (up && kind === DSP) h = 4;
    d.cells.push({ name: n.replace(/^\\/, ''), type: String(c.type), what, kind, x: +at[1], y: up ? y : -y, row: y, bel: at[3] || '', site: [0, 1], w: 1, h });
    const dirs = isObj(c.port_directions) ? c.port_directions : {};
    for (const [port, bits] of entries(c.connections)) {
      if (!Array.isArray(bits)) continue;
      for (const b of bits) {
        if (typeof b !== 'number') continue;
        if (dirs[port] === 'output') { if (!drivers.has(b)) drivers.set(b, { i, port }); } else { if (!loads.has(b)) loads.set(b, []); loads.get(b).push({ i, port }); }
      }
    }
  }
  d.nets = { drivers, loads, names: nets };
  return d;
}

// nextpnr's report, checked against the design: one of another run would draw
// lines between cells that are not where it says.
export function nextpnrPaths(rep, d) {
  if (!isObj(rep) || !Array.isArray(rep.critical_paths)) return null;
  const index = new Map(d.cells.map((c, i) => [c.name, i]));
  let right = 0, wrong = 0;
  const paths = [];
  for (const p of rep.critical_paths.slice(0, MAX_PATHS)) {
    if (!isObj(p) || !Array.isArray(p.path)) continue;
    const hops = [];
    let total = 0;
    for (const h of p.path.slice(0, MAX_HOPS)) {
      if (!isObj(h) || !isObj(h.to) || !isObj(h.from)) continue;
      const delay = finite(h.delay) || 0;
      total += delay;
      for (const e of [h.from, h.to]) {
        const i = index.get(String(e.cell).replace(/^\\/, '')), c = d.cells[i];
        if (c && Array.isArray(e.loc) && c.x === e.loc[0] && c.row === e.loc[1]) right++; else wrong++;
      }
      const from = index.get(String(h.from.cell).replace(/^\\/, '')), to = index.get(String(h.to.cell).replace(/^\\/, ''));
      if (!hops.length && from !== undefined) hops.push({ i: from, port: String(h.from.port || ''), delay: 0, wire: false, net: '' });
      if (to !== undefined) hops.push({ i: to, port: String(h.to.port || ''), delay, wire: h.type === 'routing', net: typeof h.net === 'string' ? h.net : '' });
    }
    if (!hops.length) continue;
    const clock = (s) => String(s || '').replace(/^(pos|neg)edge /, '');
    const from = String(p.from || ''), to = String(p.to || ''), f = from === to && isObj(rep.fmax) && Object.hasOwn(rep.fmax, clock(to)) ? rep.fmax[clock(to)] : null;
    const goal = f && finite(f.constraint);
    paths.push({ from: tidyClock(from), to: tidyClock(to), start: '', end: '', total, slack: goal ? 1000 / goal - total : null, mhz: from === to && total ? 1000 / total : null, goal: goal ? 1000 / goal : null, hops });
  }
  if (!right || wrong > right / 9) return { stale: true, paths: [] };
  // Against its goal first where there is one, then the longest.
  paths.sort((a, b) => (a.slack === null) - (b.slack === null) || (a.slack === null ? b.total - a.total : a.slack - b.slack));
  return { stale: false, paths };
}
const tidyClock = (s) => s.replace(/^posedge /, '').replace('<async>', 'pins').replace(/\$(SB_IO_IN|TRELLIS_IO_IN|glb_clk|glbnet)|^\$glbnet\$|_\$glb_clk|\$+$/g, '').replace(/^\$/, '') || s;

// ---- Quartus: atoms such as fiftyfivenm_lcell_comb at places such as FF_X10_Y9_N17 ----
function quartusKind(type) {
  if (/ff$/.test(type)) return REG;
  if (/^(lcell|mlab)|_lcell|_mlab/.test(type)) return LOGIC;
  if (/ram_block|m\d+k|m144k/.test(type)) return MEM;
  if (/^mac|_mac|dsp/.test(type)) return DSP;
  if (/clk|pll|clock/.test(type)) return CLK;
  if (/^io_|ddio|buf|delay_chain|serdes|lvds/.test(type)) return IO;
  return OTHER;
}
// N counts the places in a tile, from the top (a carry chain goes up in N and
// on into the tile below). `alms`: 60 places in tens of two tables and four
// registers; otherwise 32, a table and its register by turns.
function quartusSlot(where, n, alms) {
  if (where === 'CLKCTRL') return cellAt(2, 3, n % 5, 5);
  if (where === 'PLL') return [2 / 3, 0, 1, 1];
  if (/^M\d+K$/.test(where)) return [0, 0, 1, 1];
  const reg = where === 'FF';
  if (reg || /^(LC|LAB|MLAB)/.test(where)) {
    if (alms) { const r = cellAt(reg ? 2 + (n % 3 > 1) : 0, 4, Math.max(0, 19 - Math.floor(n / 3)), 20); if (!reg) r[2] = 0.5; return r; }
    return n < 32 ? [reg ? 0.64 : 0, (15 - (n >> 1)) / 16, reg ? 1 : 0.62, (16 - (n >> 1)) / 16] : null;
  }
  if (/^IO[IO]BUF$/.test(where) && n < 35) return cellAt(where === 'IOIBUF' ? 0 : 1, 3, Math.floor(n / 7), 5);
  return null;
}
// Quartus does not say how large a chip is or what its columns hold. These were
// asked of its Fitter place by place, and count up to the totals in its report:
// [first column, last, first row, last]. The logic goes around the others.
const M08 = { size: [32, 26], logic: [[1, 10, 1, 9], [11, 30, 1, 24]], mem: [[5, 5, 1, 9], [8, 8, 1, 9], [26, 26, 1, 24]], dsp: [[21, 21, 1, 24]] };
const M50 = { size: [79, 55], logic: [[1, 43, 1, 38], [44, 77, 1, 53]], mem: [[5, 5, 1, 38], [33, 33, 1, 38], [53, 53, 1, 53], [73, 73, 1, 53]], dsp: [[28, 28, 1, 38], [48, 48, 1, 53], [68, 68, 1, 53]] };
const CHIPS = {
  // `most`: a smaller chip that may use any place of a larger one, but not as many.
  '10M02': { ...M08, most: 144 }, '10M04': { ...M08, most: 252 }, '10M08': M08,
  '10M16': { size: [51, 31], logic: [[1, 25, 1, 16], [26, 49, 1, 29]], mem: [[5, 5, 1, 16], [23, 23, 1, 16], [45, 45, 1, 29]], dsp: [[18, 18, 1, 16], [40, 40, 1, 29]] },
  '10M25': { size: [61, 37], logic: [[1, 25, 1, 20], [26, 59, 1, 35]], mem: [[5, 5, 1, 20], [23, 23, 1, 20], [55, 55, 1, 35]], dsp: [[18, 18, 1, 20], [50, 50, 1, 35]] },
  '10M40': { ...M50, most: 2523 }, '10M50': M50,
};
function quartusChip(d) {
  const chip = CHIPS[d.part.slice(0, 5).toUpperCase()];
  if (!chip) return;
  const taken = new Set();
  for (const [kind, list] of [[MEM, chip.mem], [DSP, chip.dsp], [LOGIC, chip.logic]]) {
    for (const [x0, x1, y0, y1] of list) for (let x = x0; x <= x1; x++) {
      if (kind === LOGIC && taken.has(`${x},${y0}`)) continue;
      if (kind !== LOGIC) for (let y = y0; y <= y1; y++) taken.add(`${x},${y}`);
      d.tiles.push({ type: '', kind, x, y: y0, step: 1, n: y1 - y0 + 1 });
    }
  }
  d.size = chip.size;
  if (chip.most) {
    const all = d.tiles.reduce((n, t) => n + (t.kind === LOGIC ? t.n : 0), 0);
    d.remarks.push(`A design for this chip may use ${chip.most} of the ${all} logic blocks drawn here, and fewer of the memory and DSP blocks.`);
  }
}

// ---- The text file of the Vivado and Quartus scripts ----
const HEAD = /^(?:uptelier|hearthbay)-floorplan/; // files from before the new name
export const looksLikeFloorplan = (text) => String(text).slice(0, 200).replace(/^\ufeff/, '').match(HEAD) !== null;
export function parseExport(text) {
  if (!looksLikeFloorplan(text)) throw new Error('This is not a floorplan written by Uptelier\u2019s script.');
  const lines = String(text).split(/\r?\n/), v = lines[0].split('\t')[1];
  if (finite(v) !== 1) throw new Error('This floorplan was written by a newer script. Update Uptelier to open it.');
  const d = { tool: 'Vivado', design: '', part: '', unplaced: 0, cells: [], tiles: [], regions: [], size: null, up: false, separator: '/', wired: false, paths: [], notes: [], remarks: [], corner: '' };
  const span = new Map(), index = new Map();
  let ended = false, nowhere = 0;
  for (let k = 1; k < lines.length; k++) {
    const f = lines[k].split('\t'), nums = (a, b) => { const r = f.slice(a, b).map(finite); return r.length === b - a && r.every((x) => x !== null) ? r : null; };
    let r;
    if (f[0] === 'info') { if (f[1] === 'unplaced') d.unplaced = finite(f[2]) || 0; else if (f[1] === 'nowhere') nowhere = finite(f[2]) || 0; else if (f[1] === 'rows') d.up = f[2] === 'up'; else if (f[1] === 'corner') d.corner = (f[2] || '').slice(0, 200); else if (['tool', 'design', 'part'].includes(f[1])) d[f[1]] = (f[2] || '').slice(0, 200); } else if (f[0] === 'grid') { if ((r = nums(1, 3)) && r[0] > 0 && r[1] > 0) d.size = r; } else if (f[0] === 'region') { if ((r = nums(2, 6))) d.regions.push({ name: f[1], x0: r[0], y0: -r[3], x1: r[2] + 1, y1: -r[1] + 1 }); } else if (f[0] === 'tile') {
      // type, column, first row, step, how many
      if (!(r = nums(2, 6)) || r[3] < 1 || r[3] > 5000 || r[2] < 0) continue;
      const [x, y, step, n] = r;
      if (n > 1 && step > 0) span.set(f[1], Math.min(span.get(f[1]) || 99, step));
      d.tiles.push({ type: f[1], kind: tileKind(f[1]), x, y, step, n });
    } else if (f[0] === 'cell') {
      if (!(r = nums(3, 7)) || !f[1]) continue;
      index.set(f[1], d.cells.length);
      d.cells.push({ name: f[1], type: f[2] || '', what: '', kind: kindOf(f[2] || ''), x: r[0], y: d.up ? r[1] : -r[1], row: r[1], bel: f[7] || '', loc: f[8] || '', tile: f[9] || '', site: [r[2], Math.max(1, r[3])], w: 1, h: 1 });
    } else if (f[0] === 'path') {
      if (d.paths.length >= MAX_PATHS) continue;
      const [slack, goal, total] = [finite(f[1]), finite(f[5]), finite(f[6])];
      d.paths.push({ from: f[8] || f[2] || '', to: f[2] || '', start: f[3] || '', end: f[4] || '', slack, goal, total, mhz: null, levels: finite(f[7]), hops: [] });
    } else if (f[0] === 'hop') {
      const p = d.paths[d.paths.length - 1], i = index.get(f[1]);
      if (p && i !== undefined && p.hops.length < MAX_HOPS) p.hops.push({ i, port: f[2] || '', delay: finite(f[3] ?? ''), wire: f[4] === 'wire', net: '' });
    } else if (f[0] === 'end') ended = true;
  }
  if (!ended) d.notes.push('This file is not complete: the script stopped while it was writing, or still is.');
  if (!d.cells.length) throw new Error('No cell in this file has a place. Run the script on a design that is placed.');
  if (/^Quartus/.test(d.tool)) {
    d.separator = '|';
    const alms = d.cells.some((c) => /^M?LABCELL/.test(c.tile));
    for (const c of d.cells) {
      c.type = c.type.replace(/^[a-z0-9]+_(?=.)/, '');
      c.kind = quartusKind(c.type);
      c.slot = quartusSlot(c.tile, +(/\d+$/.exec(c.bel) || [0])[0], alms);
      // The parts of one multiplier, or of one pin, share its tile.
      if (!c.slot) { c.bel = `${c.tile} ${c.bel}`; c.tile = c.tile.replace(/^(DSP|IO|DDIO).*/, '$1').replace('DDIO', 'IO'); }
    }
    quartusChip(d);
    if (nowhere) d.remarks.push(`${nowhere === 1 ? '1 cell is' : `${nowhere} cells are`} not drawn: Quartus gives no column and row for some clock buffers and PLLs.`);
  }
  // A block of memory or DSP stands in one tile and reaches over the next ones.
  const high = (type) => { const s = span.get(type) || 1; return s <= 6 ? s : 1; };
  for (const t of d.tiles) t.h = high(t.type);
  for (const c of d.cells) c.h = high(c.tile);
  d.paths = d.paths.filter((p) => p.hops.length).sort((a, b) => (a.slack ?? 1e9) - (b.slack ?? 1e9));
  return d;
}
function tileKind(t) {
  if (/^CL[BE]/.test(t)) return LOGIC;
  if (/^BRAM|^URAM/.test(t)) return MEM;
  if (/DSP/.test(t)) return DSP;
  if (/IOB|^HP|^HD|^XPIO|^IOI|IOI/.test(t)) return IO;
  if (/CLK|CMT|PLL|MMCM/.test(t)) return CLK;
  return OTHER;
}

// ---- Blocks: the parts of the design a cell's name says it is in ----
// One level down, or as far as it takes until the design falls into parts.
export function blocksOf(d) {
  const sep = d.separator, dirs = d.cells.map((c) => { const p = splitName(c.name, sep); p.pop(); return p; });
  let groups = new Map();
  const depth = new Map();
  const put = (i, n) => { const k = dirs[i].slice(0, n).join(sep); depth.set(k, n); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); };
  dirs.forEach((p, i) => put(i, 1));
  for (let turn = 0; turn < 12; turn++) {
    const [big, list] = [...groups].reduce((a, b) => (b[1].length > a[1].length ? b : a));
    if (!big || list.length < d.cells.length * 0.8) break;
    const n = depth.get(big) + 1;
    if (!list.some((i) => dirs[i].length >= n)) break;
    groups.delete(big);
    for (const i of list) put(i, dirs[i].length >= n ? n : n - 1);
    if (groups.has(big) && groups.get(big).length === list.length) break;
  }
  groups = [...groups].map(([name, list]) => ({ name, list })).sort((a, b) => b.list.length - a.list.length || natural(a.name, b.name));
  const of = new Uint16Array(d.cells.length);
  groups.forEach((g, k) => { for (const i of g.list) of[i] = Math.min(k, 65535); });
  return { of, list: groups.map((g) => ({ name: g.name, count: g.list.length })) };
}
// "a/b[3]/c" -> a, b[3], c. A dot inside brackets or a name nextpnr made up is no level.
function splitName(name, sep) {
  if (name.startsWith('$')) return [name];
  const out = [];
  let depth = 0, from = 0;
  for (let i = 0; i < name.length; i++) {
    const c = name[i];
    if (c === '[') depth++; else if (c === ']') depth = Math.max(0, depth - 1); else if (c === sep && !depth && i > from) { out.push(name.slice(from, i)); from = i + 1; }
  }
  out.push(name.slice(from));
  return out;
}

// ---- Everything the picture needs ----
export function build(d) {
  const n = d.cells.length, rects = new Float32Array(n * 4), kinds = new Uint8Array(n);
  // Names with no known place in a tile get one from all names of that kind.
  const unknown = new Map(), known = new Map(), slotOf = (b) => { if (!known.has(b)) known.set(b, slot(b, !d.up)); return known.get(b); };
  for (const c of d.cells) if (!c.slot && !slotOf(c.bel)) { const k = `${c.kind} ${c.tile || ''}`; if (!unknown.has(k)) unknown.set(k, new Set()); unknown.get(k).add(c.bel); }
  const grids = new Map([...unknown].map(([k, s]) => [k, gridSlots([...s])]));
  const tiles = new Map();
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  d.cells.forEach((c, i) => {
    const s = c.slot || slotOf(c.bel) || grids.get(`${c.kind} ${c.tile || ''}`).get(c.bel) || [0, 0, 1, 1];
    // Sites of one tile side by side; those of a tall tile above each other.
    // Many of them (16 clock buffers) in rows, or each would be a hair.
    const [k, of] = c.site, part = c.h > 1 ? [0, k / of, 1, (k + 1) / of] : of > 4 ? cellAt(k % 4, 4, Math.floor(k / 4), Math.ceil(of / 4)) : [k / of, 0, (k + 1) / of, 1];
    const pad = 0.06, w = c.w - 2 * pad, h = c.h - 2 * pad, gap = 0.012;
    const px = part[2] - part[0], py = part[3] - part[1];
    rects[i * 4] = c.x + pad + (part[0] + s[0] * px) * w + gap;
    rects[i * 4 + 1] = c.y + pad + (part[1] + s[1] * py) * h + gap;
    rects[i * 4 + 2] = c.x + pad + (part[0] + s[2] * px) * w - gap;
    rects[i * 4 + 3] = c.y + pad + (part[1] + s[3] * py) * h - gap;
    kinds[i] = c.kind;
    const key = `${c.x},${c.y}`;
    let t = tiles.get(key);
    if (!t) tiles.set(key, t = { x: c.x, y: c.y, h: c.h, list: [] });
    t.list.push(i);
    x0 = Math.min(x0, c.x); y0 = Math.min(y0, c.y); x1 = Math.max(x1, c.x + c.w); y1 = Math.max(y1, c.y + c.h);
  });
  const used = [x0, y0, x1, y1];
  let box = used;
  if (d.size) {
    const [w, h] = d.size, chip = d.up ? [0, 0, w, h] : [0, -h + 1, w, 1];
    // A table that is wrong about the chip must not cut anything off.
    box = [Math.min(chip[0], x0), Math.min(chip[1], y0), Math.max(chip[2], x1), Math.max(chip[3], y1)];
  }
  const turn = d.up ? 1 : -1, ground = d.tiles.map((t) => ({ kind: t.kind, x: t.x, y: turn * t.y, step: turn * t.step, n: t.n, h: t.h }));
  const blocks = blocksOf(d), counts = KINDS.map(() => 0);
  for (const k of kinds) counts[k]++;
  return {
    info: {
      tool: d.tool, design: d.design, part: d.part, cells: n, unplaced: d.unplaced, tiles: tiles.size, notes: d.notes, remarks: d.remarks || [], corner: d.corner || '', separator: d.separator, wired: d.wired, whole: !!d.size,
      counts, blocks: blocks.list.slice(0, 400), blockCount: blocks.list.length, box, used, regions: d.regions, ground,
    },
    rects, kinds, blocks: blocks.of, tiles: [...tiles.values()],
  };
}
export const pathList = (d) => d.paths.map((p) => ({ ...p, hops: p.hops.map((h) => ({ ...h, name: d.cells[h.i].name, type: d.cells[h.i].type })) }));

// ---- Questions ----
export function describe(d, i) {
  const c = d.cells[i];
  if (!c) return null;
  const out = { i, name: c.name, type: c.type, what: c.what, kind: KINDS[c.kind], place: c.loc && d.up ? c.loc : c.loc ? `${c.loc}${c.bel ? ` ${c.bel.slice(c.bel.lastIndexOf('.') + 1)}` : ''}` : `X${c.x} Y${c.row}${c.bel ? ` ${c.bel}` : ''}`, from: [], to: [], more: 0, wide: 0 };
  if (!d.nets) return out;
  const { drivers, loads, names } = d.nets, seenFrom = new Set(), seenTo = new Set();
  for (const [b, l] of loads) {
    if (!l.some((x) => x.i === i)) continue;
    const s = drivers.get(b);
    if (!s || seenFrom.has(s.i) || s.i === i) continue;
    seenFrom.add(s.i);
    // A clock or reset goes everywhere: named, not drawn.
    out.from.push({ i: s.i, name: d.cells[s.i].name, net: names.get(b) || '', wide: l.length > 64 });
  }
  for (const [b, s] of drivers) {
    if (s.i !== i) continue;
    for (const x of loads.get(b) || []) {
      if (seenTo.has(x.i) || x.i === i) continue;
      seenTo.add(x.i);
      if (out.to.length < MAX_SHOWN) out.to.push({ i: x.i, name: d.cells[x.i].name, net: names.get(b) || '', wide: false }); else out.more++;
    }
  }
  return out;
}
export function find(d, query, limit = 80) {
  const q = query.trim().toLowerCase(), hit = [];
  if (!q) return { list: [], count: 0 };
  let count = 0;
  for (let i = 0; i < d.cells.length; i++) {
    const c = d.cells[i], n = c.name.toLowerCase(), at = n.indexOf(q);
    if (at < 0 && !c.type.toLowerCase().includes(q) && !(c.loc && c.loc.toLowerCase() === q)) continue;
    count++;
    hit.push({ i, name: c.name, type: c.type, rank: (n === q ? 0 : at === 0 ? 1 : at > 0 ? 2 : 3) * 1000 + Math.min(999, n.length) });
    if (hit.length > 5000) break;
  }
  hit.sort((a, b) => a.rank - b.rank || natural(a.name, b.name));
  return { list: hit.slice(0, limit).map(({ i, name, type }) => ({ i, name, type })), count };
}
