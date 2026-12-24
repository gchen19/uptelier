// DrawingML shape geometry: evaluates the guide formulas of preset and custom
// shapes and turns their paths into plain commands. Pure: no DOM, no canvas.
//
//   shapePaths(def, w, h, adj) -> { paths: [{ cmds, fill, stroke, close }], rect }
//   cmds: ['M',x,y] ['L',x,y] ['C',x1,y1,x2,y2,x,y] ['Q',…] ['Z'] in shape units
//
// `def` is an entry of vendor/ooxml-presets/presets.json, or customDef(node).
import { child, kids } from './xml.js';

const A = 60000; // angles are in 1/60000 degree
const RAD = Math.PI / (180 * A);

function builtins(w, h) {
  const ss = Math.min(w, h), ls = Math.max(w, h);
  const g = {
    l: 0, t: 0, r: w, b: h, w, h, hc: w / 2, vc: h / 2, ss, ls,
    cd2: 180 * A, cd4: 90 * A, cd8: 45 * A, '3cd4': 270 * A, '3cd8': 135 * A, '5cd8': 225 * A, '7cd8': 315 * A,
  };
  for (const d of [2, 3, 4, 5, 6, 8, 10, 12, 32]) { g['wd' + d] = w / d; g['hd' + d] = h / d; }
  for (const d of [2, 4, 6, 8, 16, 32]) g['ssd' + d] = ss / d;
  return g;
}

export function evalFormula(f, get) {
  const p = f.trim().split(/\s+/);
  const [x, y, z] = [get(p[1]), get(p[2]), get(p[3])];
  switch (p[0]) {
    case 'val': return x;
    case '*/': return z ? (x * y) / z : 0;
    case '+-': return x + y - z;
    case '+/': return z ? (x + y) / z : 0;
    case '?:': return x > 0 ? y : z;
    case 'abs': return Math.abs(x);
    case 'at2': return Math.atan2(y, x) / RAD;
    case 'cat2': return x * Math.cos(Math.atan2(z, y));
    case 'sat2': return x * Math.sin(Math.atan2(z, y));
    case 'cos': return x * Math.cos(y * RAD);
    case 'sin': return x * Math.sin(y * RAD);
    case 'tan': return x * Math.tan(y * RAD);
    case 'max': return Math.max(x, y);
    case 'min': return Math.min(x, y);
    case 'mod': return Math.hypot(x, y, z);
    case 'pin': return y < x ? x : y > z ? z : y;
    case 'sqrt': return Math.sqrt(Math.max(0, x));
    default: return 0;
  }
}

export function shapePaths(def, w, h, adj = {}) {
  const g = builtins(w, h);
  const get = (k) => {
    if (k === undefined) return 0;
    if (Object.prototype.hasOwnProperty.call(g, k)) return g[k];
    const n = Number(k);
    return Number.isFinite(n) ? n : 0;
  };
  for (const [n, f] of def.av || []) g[n] = adj[n] !== undefined ? evalFormula(adj[n], get) : evalFormula(f, get);
  for (const [n, f] of def.gd || []) g[n] = evalFormula(f, get);
  const paths = [];
  for (const p of def.p || []) {
    // A path may have its own coordinate size, stretched over the shape.
    const sx = p.w ? w / p.w : 1, sy = p.h ? h / p.h : 1;
    const t = p.d.split(' ');
    const cmds = [];
    let cx = 0, cy = 0, mx = 0, my = 0;
    let i = 0;
    const X = () => get(t[i++]) * sx, Y = () => get(t[i++]) * sy;
    while (i < t.length) {
      const c = t[i++];
      if (c === 'M' || c === 'L') { cx = X(); cy = Y(); if (c === 'M') { mx = cx; my = cy; } cmds.push([c, cx, cy]); }
      else if (c === 'C') { const a = [X(), Y(), X(), Y(), X(), Y()]; cx = a[4]; cy = a[5]; cmds.push(['C', ...a]); }
      else if (c === 'Q') { const a = [X(), Y(), X(), Y()]; cx = a[2]; cy = a[3]; cmds.push(['Q', ...a]); }
      else if (c === 'Z') { cmds.push(['Z']); cx = mx; cy = my; }
      else if (c === 'A') {
        const rx = get(t[i++]) * sx, ry = get(t[i++]) * sy, st = get(t[i++]), sw = get(t[i++]);
        const e = arc(cx, cy, rx, ry, st * RAD, sw * RAD, cmds);
        cx = e[0]; cy = e[1];
      }
    }
    paths.push({ cmds, fill: p.fill || 'norm', stroke: p.stroke !== 'false' && p.stroke !== '0' });
  }
  const r = def.r ? def.r.map(get) : [0, 0, w, h];
  return { paths, rect: r };
}

// arcTo starts at the current point; st and sw are visual angles of an ellipse.
function arc(x0, y0, rx, ry, st, sw, cmds) {
  if (!(rx > 0) || !(ry > 0) || !sw || !Number.isFinite(rx + ry + st + sw)) return [x0, y0];
  const param = (a) => Math.atan2(Math.sin(a) * rx, Math.cos(a) * ry);
  let a0 = param(st);
  let da;
  if (Math.abs(sw) >= 2 * Math.PI - 1e-6) da = Math.sign(sw) * 2 * Math.PI;
  else {
    da = param(st + sw) - a0;
    if (sw > 0) while (da < 0) da += 2 * Math.PI; else while (da > 0) da -= 2 * Math.PI;
  }
  const cx = x0 - rx * Math.cos(a0), cy = y0 - ry * Math.sin(a0);
  const n = Math.max(1, Math.ceil(Math.abs(da) / (Math.PI / 2)));
  const d = da / n, k = (4 / 3) * Math.tan(d / 4);
  let x = x0, y = y0;
  for (let i = 0; i < n; i++) {
    const a1 = a0 + d;
    const ex = cx + rx * Math.cos(a1), ey = cy + ry * Math.sin(a1);
    cmds.push(['C', x - k * rx * Math.sin(a0), y + k * ry * Math.cos(a0), ex + k * rx * Math.sin(a1), ey - k * ry * Math.cos(a1), ex, ey]);
    a0 = a1; x = ex; y = ey;
  }
  return [x, y];
}

// <a:custGeom> in the same form as a preset.
export function customDef(node) {
  const gd = (n) => kids(child(node, n), 'gd').map((k) => [k.attrs.name, k.attrs.fmla || 'val 0']);
  const rect = child(node, 'rect');
  return {
    av: gd('avLst'), gd: gd('gdLst'),
    r: rect ? ['l', 't', 'r', 'b'].map((k) => rect.attrs[k]) : undefined,
    p: kids(child(node, 'pathLst'), 'path').map((p) => ({
      w: +p.attrs.w || 0, h: +p.attrs.h || 0, fill: p.attrs.fill, stroke: p.attrs.stroke,
      d: p.kids.map((k) => {
        const pts = kids(k, 'pt').map((q) => `${q.attrs.x} ${q.attrs.y}`).join(' ');
        switch (k.name) {
          case 'moveTo': return `M ${pts}`;
          case 'lnTo': return `L ${pts}`;
          case 'cubicBezTo': return `C ${pts}`;
          case 'quadBezTo': return `Q ${pts}`;
          case 'arcTo': return `A ${k.attrs.wR} ${k.attrs.hR} ${k.attrs.stAng} ${k.attrs.swAng}`;
          case 'close': return 'Z';
          default: return '';
        }
      }).filter(Boolean).join(' '),
    })),
  };
}

export const adjustments = (geom) => Object.fromEntries(kids(child(geom, 'avLst'), 'gd').map((k) => [k.attrs.name, k.attrs.fmla || 'val 0']));
