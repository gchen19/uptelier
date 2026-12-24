// DrawingML colours and fills (slides and charts). Pure.
import { child, kids, num } from './xml.js';

const PRESET = {
  black: '000000', white: 'ffffff', red: 'ff0000', green: '008000', lime: '00ff00', blue: '0000ff', yellow: 'ffff00', cyan: '00ffff', aqua: '00ffff',
  magenta: 'ff00ff', fuchsia: 'ff00ff', gray: '808080', grey: '808080', ltGray: 'd3d3d3', lightGray: 'd3d3d3', dkGray: 'a9a9a9', darkGray: 'a9a9a9', silver: 'c0c0c0',
  maroon: '800000', navy: '000080', olive: '808000', purple: '800080', teal: '008080', orange: 'ffa500', brown: 'a52a2a', pink: 'ffc0cb', gold: 'ffd700',
  indigo: '4b0082', violet: 'ee82ee', tan: 'd2b48c', beige: 'f5f5dc', coral: 'ff7f50', crimson: 'dc143c', salmon: 'fa8072', khaki: 'f0e68c', turquoise: '40e0d0',
  dkBlue: '00008b', darkBlue: '00008b', dkGreen: '006400', darkGreen: '006400', dkRed: '8b0000', darkRed: '8b0000', ltBlue: 'add8e6', lightBlue: 'add8e6',
  ltGreen: '90ee90', lightGreen: '90ee90', dkOrange: 'ff8c00', darkOrange: 'ff8c00', royalBlue: '4169e1', steelBlue: '4682b4', skyBlue: '87ceeb',
  dodgerBlue: '1e90ff', slateGray: '708090', dimGray: '696969', whiteSmoke: 'f5f5f5', forestGreen: '228b22', seaGreen: '2e8b57', tomato: 'ff6347',
};
const hex = (h) => { const n = parseInt(h, 16); return Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [0, 0, 0]; };
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const toLin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const toSrgb = (c) => 255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

export function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (!d) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}
export function hslToRgb([h, s, l]) {
  if (!s) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  const f = (t) => { t = ((t % 1) + 1) % 1; return 255 * (t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p); };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)];
}

const COLOR = new Set(['srgbClr', 'schemeClr', 'sysClr', 'prstClr', 'hslClr', 'scrgbClr']);
export const isColor = (n) => COLOR.has(n.name);

// scheme: { accent1: 'rrggbb', …, map: { bg1: 'lt1', … } }; ph = the colour that
// stands in for phClr inside theme fills. -> { rgb: [r,g,b], a } or null
export function parseColor(node, scheme, ph) {
  if (!node) return null;
  if (!COLOR.has(node.name)) { node = node.kids.find(isColor); if (!node) return null; }
  let rgb, a = 1;
  const at = node.attrs;
  switch (node.name) {
    case 'srgbClr': rgb = hex(at.val); break;
    case 'sysClr': rgb = hex(at.lastClr || (at.val === 'window' ? 'ffffff' : '000000')); break;
    case 'prstClr': rgb = hex(PRESET[at.val] || '000000'); break;
    case 'scrgbClr': rgb = [at.r, at.g, at.b].map((v) => toSrgb(clamp(num(v) / 1e5))); break;
    case 'hslClr': rgb = hslToRgb([num(at.hue) / 21600000, num(at.sat) / 1e5, num(at.lum) / 1e5]); break;
    default: {
      if (at.val === 'phClr') { if (!ph) return null; rgb = ph.rgb.slice(); a = ph.a; break; }
      const k = (scheme.map && scheme.map[at.val]) || at.val;
      rgb = hex(scheme[k] || scheme[{ tx1: 'dk1', bg1: 'lt1', tx2: 'dk2', bg2: 'lt2' }[k]] || '000000');
    }
  }
  for (const m of node.kids) {
    const v = num(m.attrs.val) / 1e5;
    if (m.name === 'alpha') a = v;
    else if (m.name === 'alphaMod') a *= v;
    else if (m.name === 'alphaOff') a += v;
    else if (/^(lum|sat|hue)(Mod|Off)?$/.test(m.name)) {
      const c = rgbToHsl(rgb);
      const i = { h: 0, s: 1, l: 2 }[m.name[0]];
      if (m.name.endsWith('Mod')) c[i] *= v; else if (m.name.endsWith('Off')) c[i] += i === 0 ? num(m.attrs.val) / 21600000 : v; else c[i] = i === 0 ? num(m.attrs.val) / 21600000 : v;
      c[1] = clamp(c[1]); c[2] = clamp(c[2]);
      rgb = hslToRgb(c);
    } else if (m.name === 'tint') rgb = rgb.map((c) => toSrgb(toLin(c) * v + 1 - v));
    else if (m.name === 'shade') rgb = rgb.map((c) => toSrgb(toLin(c) * v));
    else if (m.name === 'gray') { const y = 0.3 * rgb[0] + 0.59 * rgb[1] + 0.11 * rgb[2]; rgb = [y, y, y]; }
    else if (m.name === 'inv') rgb = rgb.map((c) => 255 - c);
    else if (m.name === 'comp') { const c = rgbToHsl(rgb); c[0] = (c[0] + 0.5) % 1; rgb = hslToRgb(c); }
  }
  return { rgb: rgb.map((c) => Math.round(clamp(c, 0, 255))), a: clamp(a) };
}
export const css = (c) => (c ? (c.a >= 1 ? `rgb(${c.rgb.join(',')})` : `rgba(${c.rgb.join(',')},${+c.a.toFixed(3)})`) : null);

// The fill among a node's children:
//   undefined (says nothing) | { t: 'none' } | { t: 'solid', c } | { t: 'group' }
//   | { t: 'grad', stops: [[0..1, css]], ang, path } | { t: 'pat', fg, bg, k }
//   | { t: 'img', part, svg, crop, tile, alpha }
export function parseFill(node, scheme, ph, rel) {
  if (!node) return undefined;
  for (const k of node.kids) {
    if (k.name === 'noFill') return { t: 'none' };
    if (k.name === 'grpFill') return { t: 'group' };
    if (k.name === 'solidFill') { const c = parseColor(k, scheme, ph); return c ? { t: 'solid', c: css(c) } : undefined; }
    if (k.name === 'gradFill') {
      const stops = kids(child(k, 'gsLst'), 'gs').map((s) => [clamp(num(s.attrs.pos) / 1e5), css(parseColor(s, scheme, ph)) || 'rgba(0,0,0,0)']).sort((a, b) => a[0] - b[0]);
      if (!stops.length) return undefined;
      const lin = child(k, 'lin'), path = child(k, 'path');
      return { t: 'grad', stops, ang: lin ? num(lin.attrs.ang) / 60000 : path ? 0 : 90, path: path ? path.attrs.path || 'circle' : null };
    }
    if (k.name === 'pattFill') return { t: 'pat', k: k.attrs.prst || 'pct50', fg: css(parseColor(child(k, 'fgClr'), scheme, ph)) || '#000', bg: css(parseColor(child(k, 'bgClr'), scheme, ph)) || '#fff' };
    if (k.name === 'blipFill') return parseBlip(k, rel);
  }
  return undefined;
}

// rel(id) -> media part name
export function parseBlip(node, rel) {
  const blip = child(node, 'blip');
  const out = { t: 'img', part: null, svg: null, crop: null, tile: null, alpha: 1 };
  if (blip) {
    out.part = rel(blip.attrs['r:embed']) || null;
    const am = child(blip, 'alphaModFix');
    if (am) out.alpha = clamp(num(am.attrs.amt, 1e5) / 1e5);
    for (const e of kids(child(blip, 'extLst'), 'ext')) { const s = child(e, 'svgBlip'); if (s) out.svg = rel(s.attrs['r:embed']) || null; }
  }
  const box = (n) => (n ? ['l', 't', 'r', 'b'].map((k) => num(n.attrs[k]) / 1e5) : null);
  out.crop = box(child(node, 'srcRect'));
  if (out.crop && out.crop.every((v) => !v)) out.crop = null;
  out.inset = box(child(node, 'stretch', 'fillRect'));
  const tile = child(node, 'tile');
  if (tile) out.tile = { sx: num(tile.attrs.sx, 1e5) / 1e5, sy: num(tile.attrs.sy, 1e5) / 1e5 };
  return out;
}

export const DEFAULT_SCHEME = {
  dk1: '000000', lt1: 'ffffff', dk2: '44546a', lt2: 'e7e6e6', accent1: '4472c4', accent2: 'ed7d31', accent3: 'a5a5a5', accent4: 'ffc000', accent5: '5b9bd5', accent6: '70ad47', hlink: '0563c1', folHlink: '954f72',
};
export function parseScheme(theme) {
  const out = { ...DEFAULT_SCHEME };
  const cs = child(theme, 'themeElements', 'clrScheme');
  for (const k of cs ? cs.kids : []) {
    const c = k.kids[0];
    if (c) out[k.name] = c.attrs.lastClr || c.attrs.val || out[k.name];
  }
  return out;
}
