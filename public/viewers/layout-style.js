// Names, colours and drawing order for mask layers. In order of trust: a
// KLayout .lyp next to the file, the names the file itself carries, the layer
// tables of the open PDKs, and otherwise plain numbers with distinct colours.

// Fill patterns by number: solid, hatches, dots… (the bits are in layout-raster.js).
export const HOLLOW = -1;

const METALS = ['#4c8dff', '#f062c0', '#2fd3c9', '#a77bff', '#f2c230', '#ff8a4c', '#8bd450', '#ff6b7a', '#6fb7ff', '#d3a56b', '#c9e265', '#ff9ed2'];
const ROLE = {
  well: { color: '#3fae7a', pattern: HOLLOW, rank: 10 },
  implant: { color: '#8f8a80', pattern: HOLLOW, rank: 12 },
  mark: { color: '#8a94a3', pattern: HOLLOW, rank: 5 },
  diff: { color: '#3ecf5b', pattern: 1, rank: 20 },
  tap: { color: '#b5b83a', pattern: 1, rank: 21 },
  poly: { color: '#ff5a4f', pattern: 2, rank: 30 },
  contact: { color: '#e8e2d2', pattern: 0, rank: 40 },
  local: { color: '#d8b07a', pattern: 3, rank: 50 },
  cap: { color: '#9fb4c8', pattern: 6, rank: 145 },
  pad: { color: '#e9d8a6', pattern: 7, rank: 190 },
  text: { color: '#c8c2b8', pattern: HOLLOW, rank: 195 },
};
const metal = (n) => ({ color: METALS[(n - 1) % METALS.length], pattern: [1, 2, 3, 4, 5, 6, 7, 8][(n - 1) % 8], rank: 50 + n * 10 });
const via = (n) => ({ color: mix(METALS[(n - 1) % METALS.length], '#ffffff', 0.45), pattern: 0, rank: 55 + n * 10 });

export function hex(c) { const v = parseInt(c.slice(1), 16); return [(v >> 16) & 255, (v >> 8) & 255, v & 255]; }
const toHex = (r) => '#' + r.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
export function mix(a, b, k) { const x = hex(a), y = hex(b); return toHex(x.map((v, i) => v + (y[i] - v) * k)); }
const lum = (c) => { const f = hex(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
export const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
// A colour picked for one background, made to stand out on another.
export function readable(color, bg, min = 2.2) {
  const to = lum(bg) > 0.4 ? '#000000' : '#ffffff';
  let c = color;
  for (let i = 0; i < 8 && contrast(c, bg) < min; i++) c = mix(c, to, 0.18);
  return c;
}

// The open PDKs, enough to call a layer by its name. [layer/datatype, name, role]
const SKY = {
  '64/20': ['nwell', 'well'], '64/18': ['dnwell', 'well'], '64/44': ['pwell', 'well'], '65/20': ['diff', 'diff'], '65/44': ['tap', 'tap'], '66/20': ['poly', 'poly'], '66/44': ['licon1', 'contact'],
  '67/20': ['li1', 'local'], '67/44': ['mcon', 'contact'], '68/20': ['met1', 'm1'], '68/44': ['via', 'v1'], '69/20': ['met2', 'm2'], '69/44': ['via2', 'v2'], '70/20': ['met3', 'm3'], '70/44': ['via3', 'v3'],
  '71/20': ['met4', 'm4'], '71/44': ['via4', 'v4'], '72/20': ['met5', 'm5'], '76/20': ['pad', 'pad'], '89/44': ['capm', 'cap'], '97/44': ['cap2m', 'cap'],
  '93/44': ['nsdm', 'implant'], '94/20': ['psdm', 'implant'], '95/20': ['npc', 'implant'], '78/44': ['hvtp', 'implant'], '125/44': ['lvtn', 'implant'], '75/20': ['hvi', 'implant'], '86/20': ['rpm', 'implant'],
  '81/4': ['areaid.sc', 'mark'], '81/23': ['areaid.diode', 'mark'], '81/2': ['areaid.core', 'mark'], '81/14': ['areaid.tap', 'mark'], '235/4': ['prBoundary', 'mark'], '236/0': ['boundary', 'mark'], '83/44': ['text', 'text'], '122/16': ['pwell pin', 'well'], '64/59': ['pwell label', 'well'], '66/15': ['poly short', 'mark'],
};
const SKY_BASE = { 64: ['nwell', 'well'], 65: ['diff', 'diff'], 66: ['poly', 'poly'], 67: ['li1', 'local'], 68: ['met1', 'm1'], 69: ['met2', 'm2'], 70: ['met3', 'm3'], 71: ['met4', 'm4'], 72: ['met5', 'm5'] };
const SKY_PURPOSE = { 5: 'label', 16: 'pin', 4: 'boundary', 10: 'blockage', 13: 'res', 14: 'cut', 23: 'net', 25: 'probe', 15: 'short' };
const GF = {
  0: ['PR boundary', 'mark'], 12: ['DNWELL', 'well'], 21: ['Nwell', 'well'], 204: ['LVPWELL', 'well'], 22: ['COMP', 'diff'], 30: ['Poly2', 'poly'], 31: ['Pplus', 'implant'], 32: ['Nplus', 'implant'], 49: ['SAB', 'implant'], 55: ['Dualgate', 'implant'], 24: ['ESD', 'implant'],
  33: ['Contact', 'contact'], 34: ['Metal1', 'm1'], 35: ['Via1', 'v1'], 36: ['Metal2', 'm2'], 38: ['Via2', 'v2'], 42: ['Metal3', 'm3'], 40: ['Via3', 'v3'], 46: ['Metal4', 'm4'], 41: ['Via4', 'v4'], 81: ['Metal5', 'm5'], 82: ['Via5', 'v5'], 53: ['MetalTop', 'm6'], 37: ['Pad', 'pad'], 75: ['FuseTop', 'cap'],
};
const GF_PURPOSE = { 0: '', 4: 'dummy', 10: 'label', 3: 'slot', 5: 'blockage' };
const IHP = {
  1: ['Activ', 'diff'], 5: ['GatPoly', 'poly'], 128: ['PolyRes', 'implant'], 31: ['NWell', 'well'], 32: ['nBuLay', 'well'], 46: ['PWell', 'well'], 14: ['pSD', 'implant'], 7: ['nSD', 'implant'], 28: ['SalBlock', 'implant'], 44: ['ThickGateOx', 'implant'], 6: ['Cont', 'contact'],
  8: ['Metal1', 'm1'], 19: ['Via1', 'v1'], 10: ['Metal2', 'm2'], 29: ['Via2', 'v2'], 30: ['Metal3', 'm3'], 49: ['Via3', 'v3'], 50: ['Metal4', 'm4'], 66: ['Via4', 'v4'], 67: ['Metal5', 'm5'], 125: ['TopVia1', 'v5'], 126: ['TopMetal1', 'm6'], 133: ['TopVia2', 'v6'], 134: ['TopMetal2', 'm7'], 36: ['MIM', 'cap'], 9: ['Passiv', 'pad'], 63: ['TEXT', 'text'], 189: ['prBoundary', 'mark'], 39: ['EdgeSeal', 'mark'], 40: ['Substrate', 'mark'], 41: ['dfpad', 'pad'], 51: ['HeatTrans', 'mark'], 99: ['Recog', 'mark'],
};
const IHP_PURPOSE = { 0: '', 2: 'pin', 22: 'filler', 23: 'nofill', 24: 'slit', 25: 'text', 1: 'label' };

// Only when cell names or the file itself say so: layer numbers mean nothing
// without their process.
export function guessPdk(cellNames) {
  let sky = 0, gf = 0, ihp = 0;
  for (const n of cellNames) { if (n.startsWith('sky130_')) sky++; else if (n.startsWith('gf180mcu_')) gf++; else if (n.startsWith('sg13g2_') || n.startsWith('sg13_')) ihp++; }
  const m = Math.max(sky, gf, ihp);
  return !m ? '' : m === sky ? 'sky130' : m === gf ? 'gf180mcu' : 'ihp-sg13g2';
}
function pdkLayer(pdk, l, d) {
  if (pdk === 'sky130') {
    const e = SKY[l + '/' + d];
    if (e) return { name: e[0], role: e[1] };
    const b = SKY_BASE[l];
    if (b) return { name: `${b[0]} ${SKY_PURPOSE[d] || d}`, role: b[1], sub: true };
  }
  const t = pdk === 'gf180mcu' ? [GF, GF_PURPOSE] : pdk === 'ihp-sg13g2' ? [IHP, IHP_PURPOSE] : null;
  const e = t && t[0][l];
  if (!e) return null;
  const p = t[1][d];
  return { name: p === '' ? e[0] : `${e[0]} ${p === undefined ? d : p}`, role: e[1], sub: p !== '' };
}

// A role from a layer name (LEF/DEF and named OASIS layers).
export function roleOf(name) {
  const n = name.toLowerCase();
  let m = /^(?:met(?:al)?|m)_?(\d+)/.exec(n);
  if (m) return 'm' + Math.max(1, +m[1]);
  if (/^topmetal/.test(n)) return 'm7';
  m = /^(?:via|v)_?(\d*)/.exec(n);
  if (m && (n.startsWith('via') || m[1])) return 'v' + Math.max(1, +(m[1] || 1));
  if (/^li\d*$|^li1|^local/.test(n)) return 'local';
  if (/^(mcon|licon|cont|co$|ct$)/.test(n)) return 'contact';
  if (/well|^nw$|^pw$/.test(n)) return 'well';
  if (/^(poly|gatpoly|gate|po$)/.test(n)) return 'poly';
  if (/^(diff|activ|od$|comp$|tap$)/.test(n)) return 'diff';
  if (/bound|outline/.test(n)) return 'mark';
  return '';
}
const byRole = (r) => (ROLE[r] || (/^m\d+$/.test(r) ? metal(+r.slice(1)) : /^v\d+$/.test(r) ? via(+r.slice(1)) : null));

const SPECIAL = {
  'Die area': { color: '#c9c3b8', pattern: HOLLOW, rank: 1 },
  Rows: { color: '#6d7f95', pattern: HOLLOW, rank: 2 },
  'Cell outline': { color: '#8fa3bd', pattern: HOLLOW, rank: 3 },
  'Placement blockage': { color: '#d05a5a', pattern: 6, rank: 4 },
};

// -> per layer { name, color, pattern, rank, visible, known }
export function layerStyles(layers, { cellNames = [], lyp = null } = {}) {
  const pdk = guessPdk(cellNames);
  const map = new Map();
  if (lyp) lyp.forEach((e, i) => { const k = e.layer + '/' + e.datatype; if (!map.has(k)) map.set(k, { ...e, i }); });
  const styles = layers.map((l, i) => {
    const key = l.layer + '/' + l.datatype;
    const from = map.get(key) || map.get(l.layer + '/*');
    const known = pdkLayer(pdk, l.layer, l.datatype);
    const sp = l.special && SPECIAL[l.name];
    const role = sp ? null : known ? known.role : roleOf(l.base || l.name || (from && from.name) || '');
    const base = sp || byRole(role) || generic(l, i);
    const s = { name: l.name || (from && from.name) || (known && known.name) || key, color: base.color, pattern: base.pattern, rank: base.rank, visible: true, known: !!(l.name || from || known) };
    if (l.purpose === 'blockage') { s.pattern = 7; s.color = mix(base.color, '#808080', 0.45); s.rank -= 4; } else if (l.purpose === 'power') { s.pattern = (base.pattern % 8) + 1; s.color = mix(base.color, '#ffffff', 0.2); s.rank -= 1; } else if (l.purpose === 'pin') { s.color = mix(base.color, '#ffffff', 0.35); s.rank += 1; }
    if (known && known.sub && !from) { s.pattern = HOLLOW; s.color = mix(base.color, '#ffffff', 0.25); s.rank += 1; }
    if (from) {
      if (from.color) s.color = from.color;
      if (from.frame) s.frame = from.frame;
      if (from.pattern !== undefined) s.pattern = from.pattern;
      s.visible = from.visible;
      s.rank = 1000 + from.i;
    }
    return s;
  });
  return { styles, pdk };
}

// Layers nobody knows: walk the colour circle in golden steps, so neighbours in
// the list never look alike, and cycle the pattern as well.
function generic(l, i) {
  const h = (i * 137.508 + 210) % 360, light = i % 3 === 1 ? 0.7 : 0.6;
  const f = (n) => { const k = (n + h / 30) % 12; return light - 0.72 * Math.min(light, 1 - light) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return { color: toHex([f(0) * 255, f(8) * 255, f(4) * 255]), pattern: 1 + (i % 8), rank: 200 + l.layer + l.datatype / 65536 };
}

// ---- KLayout layer properties --------------------------------------------

const ent = (s) => s.replace(/&(lt|gt|amp|quot|apos);/g, (_, e) => ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e]));
// The few tags that matter, by hand: a worker has no DOMParser.
export function parseLyp(text) {
  const out = [];
  if (!/<layer-properties/.test(text)) return out;
  const re = /<(\/?)([\w-]+)\s*(\/?)>([^<]*)/g;
  const stack = [], own = new Map(); // the patterns the file brings along, by their number
  let m, n = 0, pat = null;
  while ((m = re.exec(text)) && n++ < 2e6) {
    const [, close, tag, self, val] = m;
    if (tag === 'custom-dither-pattern') {
      if (!close) pat = self ? null : { lines: [], order: 0 }; else { if (pat && pat.order) own.set(pat.order - 1, bitsFrom(pat.lines)); pat = null; }
    } else if (pat) {
      if (!close && !self) { if (tag === 'line') pat.lines.push(val.trim()); else if (tag === 'order') pat.order = +val; }
    } else if (tag === 'properties' || tag === 'group-members') {
      if (self) continue;
      if (!close) stack.push({ p: {}, parent: stack[stack.length - 1] || null });
      else {
        const e = stack.pop();
        if (e) { const l = entry(e); if (l) out.push(l); }
      }
    } else if (!close && !self && stack.length) stack[stack.length - 1].p[tag] = ent(val.trim());
  }
  for (const e of out) if (e.own !== undefined) { if (own.has(e.own)) e.pattern = own.get(e.own); delete e.own; }
  return out;
}
// "*..*" rows -> 0 (solid), HOLLOW, or rows of 32 bits, the left one first.
function bitsFrom(lines) {
  const all = lines.join('');
  if (!all.includes('*')) return HOLLOW;
  if (!/[^*]/.test(all)) return 0;
  return Uint32Array.from(lines.filter(Boolean).slice(0, 64), (s) => { let v = 0; for (let x = 0; x < 32; x++) if (s[x % s.length] === '*') v |= 1 << x; return v >>> 0; });
}
function entry({ p, parent }) {
  const s = p.source || '';
  const m = /(\d+)\s*\/\s*(\d+|\*)/.exec(s);
  if (!m) return null;
  const c = [p['fill-color'], p['frame-color']].find((v) => /^#[0-9a-f]{6,8}$/i.test(v || ''));
  let visible = p.visible !== 'false';
  for (let g = parent; g; g = g.parent) if (g.p.visible === 'false') visible = false;
  // KLayout shows "name source"; the numbers have their own column here.
  const name = (p.name || s.slice(0, m.index)).replace(/(?:\s+-)?\s*\(?\d+\/(\d+|\*)\)?(@\d+)?\s*$/, '').trim();
  const d = /^([IC])(\d+)$/.exec(p['dither-pattern'] || '');
  const e = { layer: +m[1], datatype: m[2] === '*' ? '*' : +m[2], name, visible };
  const f = p['frame-color'] || '';
  if (c) e.color = '#' + c.slice(-6).toLowerCase();
  if (c && /^#[0-9a-f]{6,8}$/i.test(f) && f.slice(-6).toLowerCase() !== e.color.slice(1)) e.frame = '#' + f.slice(-6).toLowerCase();
  if (d) e.pattern = d[1] === 'I' && d[2] === '0' ? 0 : d[1] === 'I' && d[2] === '1' ? HOLLOW : 1 + (+d[2] % 8);
  if (d && d[1] === 'C') e.own = +d[2];
  return e;
}
