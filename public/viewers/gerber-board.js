// Turns a pile of fabrication files into one board: which file is which layer,
// in what order, where the board edge is, how big it is, how many holes. Pure.
import { outlineLoops, unionBox, flatten, boardPool, NUMS, INTS, I, F } from './pcb-geom.js';
import { parseGerber, looksLikeGerber } from './gerber-parse.js';
import { parseExcellonFor, looksLikeExcellon } from './excellon-parse.js';

export const MAX_LAYERS = 80;
export const MAX_FILE = 80e6;

// ---- Naming layers -----------------------------------------------------
// A role: { type, side, n } with type copper | mask | silk | paste | outline |
// drill | other and side top | bottom | inner | ''.

const EXT = {
  gtl: ['copper', 'top'], gbl: ['copper', 'bottom'], gts: ['mask', 'top'], gbs: ['mask', 'bottom'],
  gto: ['silk', 'top'], gbo: ['silk', 'bottom'], gtp: ['paste', 'top'], gbp: ['paste', 'bottom'],
  gko: ['outline', ''], gm1: ['outline', ''], gml: ['outline', ''], oln: ['outline', ''], outline: ['outline', ''],
  cmp: ['copper', 'top'], sol: ['copper', 'bottom'], stc: ['mask', 'top'], sts: ['mask', 'bottom'],
  plc: ['silk', 'top'], pls: ['silk', 'bottom'], crc: ['paste', 'top'], crs: ['paste', 'bottom'],
  top: ['copper', 'top'], bot: ['copper', 'bottom'], smt: ['mask', 'top'], smb: ['mask', 'bottom'],
  sst: ['silk', 'top'], ssb: ['silk', 'bottom'], spt: ['paste', 'top'], spb: ['paste', 'bottom'],
  stoptop: ['mask', 'top'], stopbot: ['mask', 'bottom'], positop: ['silk', 'top'], posibot: ['silk', 'bottom'],
  pastetop: ['paste', 'top'], pastebot: ['paste', 'bottom'],
  drl: ['drill', ''], xln: ['drill', ''], exc: ['drill', ''], drd: ['drill', ''], ncd: ['drill', ''], drill: ['drill', ''], rou: ['drill', ''],
  gpt: ['other', 'top', 'pad master'], gpb: ['other', 'bottom', 'pad master'], gta: ['other', 'top', 'assembly'], gba: ['other', 'bottom', 'assembly'],
};
// Files in a fabrication folder that are never layers.
const NOT_LAYER = /\.(pdf|png|jpe?g|svg|csv|xlsx?|zip|rar|7z|html?|md|json|gbrjob|kicad_\w+|sch|brd|dsn|step|stp|stl|ipc|d356|net|rpt|rep|ldp|apr|drr|extrep|log|xml|docx?|exe|dll|py|lht|gvp|js|css|c|h|cpp|v|wav|mp[34])$/i;

const has = (s, re) => re.test(s);
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const sided = (side, what) => cap(side ? `${side} ${what}` : what);
// The X2 names of layers that are not part of the board itself, in words.
const DRAWING = {
  assemblydrawing: 'assembly drawing', fabricationdrawing: 'fabrication drawing', arraydrawing: 'panel drawing', otherdrawing: 'drawing', drillmap: 'drill map', drawing: 'drawing',
  component: 'components', glue: 'adhesive', pads: 'pads', keepout: 'keep-out', 'keep-out': 'keep-out', vcut: 'V-score', vcutmap: 'V-score map', viafill: 'via fill', viatenting: 'via tenting',
  heatsinkmask: 'heatsink mask', peelablemask: 'peelable mask', carbonmask: 'carbon', goldmask: 'gold', silvermask: 'silver', depthrout: 'depth routing', other: 'other layer',
};
// The same, by the words tools put in file names.
const DRAWING_WORDS = [
  [/drill ?(drawing|map|guide)/, 'drill drawing'], [/assy|assembly/, 'assembly'], [/court|crt ?yd/, 'courtyard'], [/adhes|glue/, 'adhesive'], [/\bfab/, 'fabrication drawing'],
  [/cmts|comments?|notes?/, 'comments'], [/dwgs/, 'drawings'], [/margin/, 'margin'], [/\buser \d+|\beco\d/, ''],
];

export function roleFromAttr(fn) {
  if (!fn || !fn.length) return null;
  const [t, a = '', b = ''] = fn;
  const side = /^top$/i.test(b) || /^top$/i.test(a) ? 'top' : /^bot/i.test(b) || /^bot/i.test(a) ? 'bottom' : '';
  const kind = String(t).toLowerCase();
  if (kind === 'copper') return { type: 'copper', side: side || 'inner', n: parseInt(a.replace(/^L/i, ''), 10) || 0, stack: true };
  if (kind === 'soldermask') return { type: 'mask', side, n: 0 };
  if (kind === 'legend') return { type: 'silk', side, n: 0 };
  if (kind === 'paste') return { type: 'paste', side, n: 0 };
  if (kind === 'profile') return { type: 'outline', side: '', n: 0 };
  if (kind === 'plated' || kind === 'nonplated') return { type: 'drill', side: '', n: 0, plated: kind === 'plated' };
  return { type: 'other', side, n: 0, label: DRAWING[kind] ? sided(side, DRAWING[kind]) : String(fn.join(' ')).slice(0, 40) };
}

export function roleFromName(name) {
  const base = name.replace(/^.*[\\/]/, '');
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  // Split words: F_Cu, copperTop, soldermask_bottom, LAYER_2 …
  const s = (dot > 0 ? base.slice(0, dot) : base).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^A-Za-z0-9]+/g, ' ').toLowerCase().trim();
  const e = EXT[ext];
  if (e) return { type: e[0], side: e[1], n: 0, sure: true, ...(e[2] ? { label: sided(e[1], e[2]) } : {}) };
  let m;
  if ((m = /^(?:g|in|gp|l)(\d{1,2})$/.exec(ext)) || (m = /^g(\d{1,2})l$/.exec(ext))) return { type: 'copper', side: 'inner', n: +m[1], sure: true };
  if (/^gm\d+$/.test(ext)) return { type: 'other', side: '', n: +ext.slice(2), label: `Mechanical ${ext.slice(2)}`, sure: true };
  // Whole words first: in "b-topmask" and "rev f bottom" the letter is part of
  // the board's name, in "F_Cu" and "x-B.Mask" it is all there is.
  let top = has(s, /\b(top|front|component|primary|prm|topside)\b|\btop|top$|^smc|smc\b|\bsym.* a$|\b(symbol|resist|metal mask) a\b/);
  let bottom = has(s, /\b(bottom|bot|back|solder side|secondary|sec)\b|bottom|bot$|\bsms\b|\b(symbol|resist|metal mask) b\b/);
  if (!top && !bottom) { top = has(s, /\b(f|t(slk|spc)?)\b/); bottom = has(s, /\b(b(slk)?)\b/); }
  const side = bottom && !has(s, /\btop\b/) ? 'bottom' : top ? 'top' : bottom ? 'bottom' : '';
  if (has(s, /drill ?(drawing|map|guide)|\b(assy\d*|assembly|fab\d*|courtyard|crt ?yd|adhes\w*|glue|cmts|dwgs|eco\d|margin|user|notes?|comments?)\b/)) {
    const w = DRAWING_WORDS.find(([re]) => re.test(s));
    return { type: 'other', side, n: 0, ...(w && w[1] ? { label: sided(side, w[1]) } : {}) };
  }
  if (has(s, /edge ?cuts|outl+ine|profile|\bcontour(?! plated)\b|board ?(shape|edge)|\bmill(ing)?\b|dimension/)) return { type: 'outline', side: '', n: 0, sure: true };
  if (has(s, /drill|\bn?pth\b|holes?\b|\bncroute\b/)) return { type: 'drill', side: '', n: 0, sure: true };
  if (has(s, /silk|\bt?b?slk\b|legend|symbol|overlay|\bss[tb]\b|nomenclature/)) return { type: 'silk', side: side || (has(s, /\bssb\b/) ? 'bottom' : 'top'), n: 0, sure: true };
  if (has(s, /paste|stencil|cream|metal mask|\bsp[bcst]\b/)) return { type: 'paste', side: has(s, /\bsp[bs]\b/) ? 'bottom' : side || 'top', n: 0, sure: true };
  if (has(s, /mask|resist|\bsm[tbcs]\b|stop/)) return { type: 'mask', side: has(s, /\bsm[bs]\b/) ? 'bottom' : side || 'top', n: 0, sure: true };
  if ((m = /\b(?:in|inner|int|layer|lyr|l|group|conductive|copper inner l|gnd|pwr|power|plane|sig|mid(?: ?layer)?)[ ]?(\d{1,2})\b/.exec(s))) {
    return { type: 'copper', side: side && has(s, /\b(top|bottom)\b/) ? side : 'inner', n: +m[1], sure: true };
  }
  if (side && has(s, /\bcu\b|copper|layer|etch|signal|\b(top|bottom|front|back)$/)) return { type: 'copper', side, n: 0, sure: true };
  // A plane named after its net: GND_layer, VCC_plane.
  if (!side && has(s, /\b(gnd|ground|vcc|vdd|pwr|power|plane|inner)( ?(plane|layer|cu|copper))?$/)) return { type: 'copper', side: 'inner', n: 0, sure: true };
  if (side && has(s, /^(top|bottom)$/)) return { type: 'copper', side, n: 0, sure: true };
  return { type: 'other', side, n: 0 };
}

const NAMES = { copper: 'copper', mask: 'solder mask', silk: 'silkscreen', paste: 'solder paste' };

export function roleLabel(role) {
  if (role.type === 'outline') return 'Board outline';
  if (role.type === 'drill') return role.plated === true ? 'Plated holes' : role.plated === false ? 'Non-plated holes' : 'Drill holes';
  if (role.type === 'copper' && role.side === 'inner') return role.n ? `Inner copper ${role.stack ? 'L' : ''}${role.n}` : 'Inner copper';
  if (NAMES[role.type]) return role.side ? `${cap(role.side)} ${NAMES[role.type]}` : cap(NAMES[role.type]);
  return role.label || 'Other layer';
}

// Top to bottom through the board, the way a stack-up is read.
const RANK = {
  'silk top': 10, 'paste top': 11, 'mask top': 12, 'copper top': 13, 'copper inner': 20,
  'copper bottom': 30, 'mask bottom': 31, 'paste bottom': 32, 'silk bottom': 33,
};
export function roleRank(r) {
  if (r.type === 'outline') return 1;
  if (r.type === 'drill') return 5;
  const v = RANK[`${r.type} ${r.side}`];
  return v === undefined ? 50 : v + (r.side === 'inner' ? Math.min(r.n, 99) / 100 : 0);
}

// Could this file be part of a fabrication package, by name alone?
export function maybeLayer(name) {
  const base = name.replace(/^.*[\\/]/, '');
  if (!base || base[0] === '.' || /(^|\/)__MACOSX\//.test(name) || NOT_LAYER.test(base)) return false;
  const ext = base.includes('.') ? base.split('.').pop().toLowerCase() : '';
  if (/^(gbr|ger|pho|art|gdo|fph|gb[a-z]|gt[a-z]|g\d{1,2}|gm\d*|gko|gp\d|cnc|tap|nc)$/.test(ext) || EXT[ext]) return true;
  if (ext === 'txt') return !/readme|license|order|param|status|report|bom|notes?/i.test(base);
  return !!roleFromName(name).sure && /^(g\w{1,3}|fdr|\d+|in\d)$/.test(ext);
}

// What each file name says about the board it belongs to: the name without the
// part that names the layer. Where that part is not a known one ("x-1-GND.gbr"
// next to "x-1-F_Cu.gbr"), the other files show where the board's name ends.
function boardStems(names) {
  const parts = names.map(boardStem);
  const known = [...new Set(parts.filter((p) => p.sure).map((p) => p.stem))].sort((a, b) => b.length - a.length);
  return parts.map((p) => (p.sure ? p.stem : known.find((k) => p.all === k || (p.all.startsWith(k) && /[^a-z0-9]/.test(p.all[k.length]))) || p.stem));
}
function boardStem(name) {
  const base = name.replace(/^.*[\\/]/, '');
  const s = base.includes('.') ? base.replace(/\.[^.]*$/, '') : base;
  const m = /^(.+?)[-_. ]+(?:[FB][_.](?:Cu|Mask|Paste|SilkS|Silkscreen|Fab|CrtYd|Courtyard|Adhes\w*)|In\d+[_.]Cu|Edge[_.]Cuts|User[_.]\w+|Margin|N?PTH|drl|drills?)$/i.exec(s);
  return { sure: !!m, all: s.toLowerCase(), stem: (m ? m[1] : s.split(/[-_. ]/)[0]).toLowerCase() };
}
const kindsOf = (names) => new Set(names.map((n) => { const r = roleFromName(n); return r.type === 'other' ? '' : `${r.type}${r.side}${r.n}`; })).size;

// Split a package's files into boards: [{ name, files }]. One board unless two
// or more sets, told apart by folder or by name, each look complete.
export function groupBoards(names) {
  const by = new Map(), stemOf = boardStems(names);
  names.forEach((n, i) => {
    const dir = /^(.*)[\\/]/.exec(n);
    const key = `${dir ? dir[1] : ''}|${stemOf[i]}`;
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(n);
  });
  const full = [...by].filter(([, f]) => f.length >= 4 && kindsOf(f) >= 4);
  if (full.length < 2) return [{ name: '', files: names }];
  const stems = new Set(full.map(([k]) => k.split('|')[1]));
  return full.map(([k, files]) => {
    const [dir, stem] = k.split('|');
    return { name: stems.size === full.length ? stem : `${dir}/${stem}`, files };
  });
}

// The files that belong to the same board as `name`, out of a folder listing.
// One folder often holds two boards (main + front panel), so files that share
// the opened file's stem win over the rest when there are enough of them.
export function boardFiles(name, entries) {
  const all = entries.filter((e) => maybeLayer(e.name));
  const stems = boardStems([name, ...all.map((e) => e.name)]);
  const mine = all.filter((e, i) => stems[i + 1] === stems[0]);
  const pick = mine.length >= 3 && kindsOf(mine.map((e) => e.name)) >= 3 ? mine : all;
  return pick.slice(0, MAX_LAYERS).map((e) => ({ name: e.name, size: e.size || 0 }));
}

// ---- Reading one file --------------------------------------------------

// Bytes -> text. Fabrication files are ASCII; attributes may hold UTF-8.
const decoder = new TextDecoder();
export function sniff(bytes) {
  const head = bytes.subarray(0, 20000);
  let odd = 0;
  for (const b of head) if (b === 0) odd++;
  if (odd > 4) return null;
  const t = decoder.decode(head);
  if (looksLikeGerber(t)) return 'gerber';
  if (looksLikeExcellon(t)) return 'drill';
  return null;
}

// files: [{ name, bytes: Uint8Array }] -> the whole board.
export function loadBoard(files, { onProgress = () => {}, limits } = {}) {
  const layers = [], skipped = [], drills = [];
  limits = { pool: boardPool(), ...limits };
  let left = files.length;
  const add = (f, layer) => {
    let role = roleFromAttr(layer.attrs.FileFunction);
    const byName = roleFromName(f.name);
    if (!role || (role.type === 'other' && byName.sure && !layer.attrs.FileFunction)) role = byName;
    if (layer.kind === 'drill') role = { type: 'drill', side: '', n: 0, plated: layer.plated };
    layers.push({ ...layer, file: f.name, role });
  };
  for (const f of files) {
    onProgress(f.name, files.length - left, files.length);
    left--;
    const kind = f.bytes.length > MAX_FILE ? null : sniff(f.bytes);
    if (!kind) { skipped.push({ name: f.name, why: f.bytes.length > MAX_FILE ? 'too large' : 'not a layer' }); continue; }
    if (kind === 'drill') { drills.push(f); continue; }
    try { add(f, parseGerber(decoder.decode(f.bytes), { limits })); } catch (e) { skipped.push({ name: f.name, why: e.message }); }
  }
  // Drills last: a vague number format is settled by where the board is.
  const edge = layers.find((l) => l.role.type === 'outline' && l.bounds);
  const board = edge ? edge.bounds : layers.filter((l) => l.role.type === 'copper').reduce((b, l) => unionBox(b, l.bounds), null);
  for (const f of drills) {
    try { add(f, parseExcellonFor(decoder.decode(f.bytes), board, { limits })); } catch (e) { skipped.push({ name: f.name, why: e.message }); }
  }
  settle(layers);
  layers.sort((a, b) => roleRank(a.role) - roleRank(b.role) || a.file.localeCompare(b.file));
  for (const l of layers) l.label = roleLabel(l.role);
  // Two files with one label (two drill files, two outlines) need telling apart.
  const seen = {};
  for (const l of layers) seen[l.label] = (seen[l.label] || 0) + 1;
  for (const l of layers) if (seen[l.label] > 1 || l.role.type === 'other') l.note = l.file.replace(/^.*[\\/]/, '');
  return { layers, skipped, ...measure(layers) };
}

// Make sense of the set: numbered copper layers without a side.
function settle(layers) {
  const copper = layers.filter((l) => l.role.type === 'copper');
  const inner = copper.filter((l) => l.role.side === 'inner').sort((a, b) => a.role.n - b.role.n);
  const top = copper.some((l) => l.role.side === 'top'), bottom = copper.some((l) => l.role.side === 'bottom');
  // L1 … Ln named by number only: the ends are the outside of the board.
  if (!top && inner.length > 1 && inner[0].role.n === 1) inner[0].role = { ...inner[0].role, side: 'top' };
  if (!bottom && inner.length > 1 && !top) inner[inner.length - 1].role = { ...inner[inner.length - 1].role, side: 'bottom' };
  // Two drill files where neither says whether it is plated.
  for (const l of layers) {
    if (l.role.type !== 'drill' || l.kind !== 'drill') continue;
    if (l.role.plated === null) {
      const n = l.file.replace(/^.*[\\/]/, '');
      if (/npth|non[-_ ]?plated|unplated|nplt/i.test(n)) l.role.plated = false;
      else if (/pth|plated|_plt/i.test(n)) l.role.plated = true;
      else if (l.tools.length && l.tools.every((t) => t.plated === true)) l.role.plated = true;
      else if (l.tools.length && l.tools.every((t) => t.plated === false)) l.role.plated = false;
    }
  }
}

// Is (x, y) inside a closed [x, y, …]? Even-odd.
function inLoop(pts, x, y) {
  let on = false;
  for (let i = 0, j = pts.length - 2; i < pts.length; j = i, i += 2) {
    if ((pts[i + 1] > y) !== (pts[j + 1] > y) && x < ((pts[j] - pts[i]) * (y - pts[i + 1])) / (pts[j + 1] - pts[i + 1]) + pts[i]) on = !on;
  }
  return on;
}

// A sample of where the board's pads and holes are.
function landmarks(layers) {
  const out = [];
  for (const l of layers) {
    if (!/^(drill|mask|copper)$/.test(l.role.type)) continue;
    const step = Math.max(1, Math.floor(l.count / 400));
    for (let q = 0; q < l.count; q += step) {
      if (!(l.ints[q * INTS + I.FLAGS] & F.FLASH)) continue;
      const p = q * NUMS;
      out.push((l.nums[p] + l.nums[p + 2]) / 2, (l.nums[p + 1] + l.nums[p + 3]) / 2);
    }
  }
  return out;
}

function spanArea(m) {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (let i = 0; i < m.length; i += 2) { a = Math.min(a, m[i]); c = Math.max(c, m[i]); b = Math.min(b, m[i + 1]); d = Math.max(d, m[i + 1]); }
  return c > a && d > b ? (c - a) * (d - b) : 0;
}

// The loops that are the board. A mechanical layer often carries a drawing
// frame and a title block too, so the board is the SMALLEST loop that holds
// nearly all pads and holes. When no single loop does (several boards side by
// side) every loop counts.
function pickLoops(loops, marks) {
  if (marks.length >= 8) {
    const holds = (l) => {
      let n = 0;
      for (let i = 0; i < marks.length; i += 2) {
        const x = marks[i], y = marks[i + 1];
        if (x >= l.box[0] && x <= l.box[2] && y >= l.box[1] && y <= l.box[3] && inLoop(l.pts, x, y)) n++;
      }
      return n / (marks.length / 2);
    };
    for (const l of [...loops].reverse()) {
      if (holds(l) < 0.95) continue;
      return { sure: true, loops: [l, ...loops.filter((o) => o !== l && o.area < l.area && inLoop(l.pts, o.pts[0], o.pts[1]))] };
    }
  }
  return { sure: false, loops };
}

export function measure(layers) {
  // The edge may be split over several files or repeated in them; without an
  // outline file it is often on one of the other mechanical layers.
  let loops = [];
  const marks = landmarks(layers);
  for (const type of ['outline', 'other']) {
    let sure = false;
    for (const l of layers) {
      if (l.role.type !== type || sure) continue;
      const found = outlineLoops(l);
      if (!found.length) continue;
      const p = pickLoops(found, marks);
      // On a mechanical layer, a loop far bigger than the parts is a drawing frame.
      if (type === 'other' && p.sure && p.loops[0].area > 2.5 * spanArea(marks)) continue;
      if (p.sure) { loops = p.loops; sure = true; } else if (type === 'outline' && (!loops.length || p.loops[0].area > loops[0].area)) loops = p.loops;
    }
    if (loops.length) break;
  }
  let outline = null, guessed = false, box = null;
  if (loops.length) {
    const min = loops[0].area * 2e-4; // tiny ones are lettering on the outline layer
    loops = loops.filter((l) => l.area > min).slice(0, 400);
    outline = loops.map((l) => Float32Array.from(l.pts));
    box = loops.reduce((b, l) => unionBox(b, l.box), null);
  } else {
    guessed = true;
    const edge = layers.find((l) => l.role.type === 'outline' && l.bounds);
    if (edge) {
      const w = edge.nums.length ? edge.nums[4] / 2 : 0; // the line's middle is the edge
      box = [edge.bounds[0] + w, edge.bounds[1] + w, edge.bounds[2] - w, edge.bounds[3] - w];
    } else {
      box = layers.filter((l) => /^(copper|mask)$/.test(l.role.type)).reduce((b, l) => unionBox(b, l.bounds), null)
        || layers.reduce((b, l) => unionBox(b, l.bounds), null);
    }
    if (box) outline = [Float32Array.from([box[0], box[1], box[2], box[1], box[2], box[3], box[0], box[3]])];
  }
  const all = layers.reduce((b, l) => unionBox(b, l.bounds), box);
  const drills = layers.filter((l) => l.role.type === 'drill');
  let holes = 0, slots = 0;
  const sizes = new Map();
  for (const l of drills) {
    for (const t of l.tools || gerberTools(l)) {
      holes += t.holes; slots += t.slots;
      const key = `${t.d.toFixed(3)}|${t.plated}`;
      const s = sizes.get(key) || { d: t.d, plated: t.plated === undefined ? null : t.plated, holes: 0, slots: 0 };
      s.holes += t.holes; s.slots += t.slots;
      sizes.set(key, s);
    }
  }
  const copper = layers.filter((l) => l.role.type === 'copper').length;
  return {
    outline, guessed, box, bounds: all, copper, holes, slots,
    drills: [...sizes.values()].sort((a, b) => a.d - b.d),
    size: box ? [box[2] - box[0], box[3] - box[1]] : [0, 0],
    isBoard: copper > 0 && layers.length > 1,
  };
}

// A drill layer written as Gerber (X2) has flashes instead of tools.
function gerberTools(l) {
  const by = new Map();
  for (let q = 0; q < l.count; q++) {
    const f = l.ints[q * INTS + I.FLAGS];
    if (!(f & F.DARK)) continue;
    const p = q * NUMS;
    const slot = !!(f & F.STROKE);
    const d = slot ? l.nums[p + 4] : Math.min(l.nums[p + 2] - l.nums[p], l.nums[p + 3] - l.nums[p + 1]);
    const key = d.toFixed(3);
    const t = by.get(key) || { d, holes: 0, slots: 0, plated: l.role.plated === undefined ? null : l.role.plated };
    if (slot) t.slots++; else t.holes++;
    by.set(key, t);
  }
  return [...by.values()];
}

// Points worth snapping to: pad and hole centres, ends of lines.
export function snapPoint(layers, x, y, reach) {
  let best = null, bd = reach;
  const tryAt = (px, py, bias = 0) => { const d = Math.hypot(px - x, py - y) + bias; if (d < bd) { bd = d; best = [px, py]; } };
  for (const l of layers) {
    for (let q = 0; q < l.count; q++) {
      const p = q * NUMS;
      if (x < l.nums[p] - reach || x > l.nums[p + 2] + reach || y < l.nums[p + 1] - reach || y > l.nums[p + 3] + reach) continue;
      const f = l.ints[q * INTS + I.FLAGS];
      if (!(f & F.DARK)) continue;
      if (f & F.FLASH) { tryAt((l.nums[p] + l.nums[p + 2]) / 2, (l.nums[p + 1] + l.nums[p + 3]) / 2); continue; }
      for (const { pts } of flatten(l.ops, 0.05, l.ints[q * INTS], l.ints[q * INTS + 1])) for (let i = 0; i < pts.length; i += 2) tryAt(pts[i], pts[i + 1], reach * 0.15);
    }
  }
  return best;
}
