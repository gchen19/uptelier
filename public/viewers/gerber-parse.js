// RS-274X / X2 Gerber -> flat geometry (see pcb-geom.js). Pure: runs in the
// parsing worker and in the tests.
//
//   parseGerber(text) -> layer from LayerBuilder.finish() plus
//     { kind: 'gerber', attrs: { FileFunction: [...] }, units, warnings, truncated }
import {
  LayerBuilder, OP, F, TooComplex, transformOps, flatten, wind, opsBox, polyPath, ringPath, hull, area,
} from './pcb-geom.js';
import * as polygonClippingModule from '../vendor/polygon-clipping/polygon-clipping.umd.min.js';

// The library is UMD: a global in the browser, a default export in Node.
const clipping = polygonClippingModule.default || globalThis.polygonClipping;

const TAU = Math.PI * 2;
const INCH = 25.4;
const MAX_REPEAT = 20000;

export function looksLikeGerber(text) {
  const head = text.slice(0, 20000);
  return /%\s*(FS[LTAID]|MO(IN|MM)|AD ?D\d|AM|LN|IP(POS|NEG)|TF\.)/.test(head) || /(^|\n)\s*(G04[^*]*\*|G36\*|G75\*|G01\*)/.test(head);
}

// ---- Aperture macros ---------------------------------------------------

// Arithmetic over $variables: + - x / and brackets.
export function evalExpr(src, vars) {
  let i = 0;
  const s = src.replace(/\s+/g, '');
  const atom = () => {
    if (s[i] === '-') { i++; return -atom(); }
    if (s[i] === '+') { i++; return atom(); }
    if (s[i] === '(') { i++; const v = sum(); if (s[i] === ')') i++; return v; }
    if (s[i] === '$') { const m = /^\$(\d+)/.exec(s.slice(i, i + 12)); if (!m) { i++; return 0; } i += m[0].length; return vars[+m[1]] || 0; }
    const m = /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(s.slice(i, i + 40));
    if (!m) { i = s.length; return 0; }
    i += m[0].length;
    return parseFloat(m[0]);
  };
  const product = () => {
    let v = atom();
    while (s[i] === 'x' || s[i] === 'X' || s[i] === '/') { const op = s[i++]; const r = atom(); v = op === '/' ? (r ? v / r : 0) : v * r; }
    return v;
  };
  function sum() {
    let v = product();
    while (s[i] === '+' || s[i] === '-') { const op = s[i++]; const r = product(); v = op === '+' ? v + r : v - r; }
    return v;
  }
  return sum();
}

const rotated = (pts, deg) => {
  if (!deg) return pts;
  const c = Math.cos((deg * Math.PI) / 180), s = Math.sin((deg * Math.PI) / 180), out = [];
  for (let i = 0; i < pts.length; i += 2) out.push(pts[i] * c - pts[i + 1] * s, pts[i] * s + pts[i + 1] * c);
  return out;
};
const rectPts = (x0, y0, x1, y1) => [x0, y0, x1, y0, x1, y1, x0, y1];

// Polygon booleans, for shapes a macro cuts out of itself (exposure off,
// thermals). Done once per aperture, on flattened outlines.
const toRings = (ops) => flatten(ops, 0.002).map(({ pts }) => { const r = []; for (let i = 0; i < pts.length; i += 2) r.push([pts[i], pts[i + 1]]); r.push(r[0]); return r; });
const toMulti = (ops) => clipping.xor([], ...toRings(ops).map((r) => [r])); // even-odd: outer minus holes
// The library gives up on rare shapes whose edges nearly coincide. On a slightly
// coarser grid they do coincide, and a pad off by 0.1 µm beats a missing pad.
function clip(op, a, b) {
  for (const grid of [0, 1e-5, 1e-4, 1e-3]) {
    const snap = (mp) => (grid ? mp.map((poly) => poly.map((ring) => ring.map(([x, y]) => [Math.round(x / grid) * grid, Math.round(y / grid) * grid]))) : mp);
    try { return clipping[op](snap(a), snap(b)); } catch (_) { /* coarser */ }
  }
  return op === 'union' ? [...a, ...b] : a;
}
function fromMulti(mp) {
  const out = [];
  for (const poly of mp) poly.forEach((ring, k) => { if (ring.length > 3) out.push(...wind(polyPath(ring.slice(0, -1).flat()), k === 0)); });
  return out;
}

// Run a macro. lines: its blocks; args: $1… ; k: file units to mm; pool.cutMs:
// the time left for cutting shapes out of shapes, which grows quickly with
// their number. Past it the uncut shape is drawn.
export function runMacro(lines, args, k, pool = { cutMs: Infinity }) {
  const vars = [0, ...args];
  const shapes = []; // { on, ops }
  const put = (on, ops) => shapes.push({ on, ops });
  for (const line of lines) {
    const def = /^\s*\$(\d+)\s*=(.*)$/.exec(line);
    if (def) { if (+def[1] < 1000) vars[+def[1]] = evalExpr(def[2], vars); continue; }
    if (/^\s*0(\D|$)/.test(line)) continue; // comment
    const v = line.split(',').map((e) => evalExpr(e, vars));
    const mm = (i) => (v[i] || 0) * k;
    const code = v[0], on = Math.round(v[1]) !== 0;
    if (code === 1) {
      const [x, y] = rotated([mm(3), mm(4)], v[5]);
      if (v[2] > 0) put(on, [OP.CIRCLE, x, y, mm(2) / 2]);
    } else if (code === 20 || code === 2) {
      const w = mm(2) / 2, dx = mm(5) - mm(3), dy = mm(6) - mm(4), L = Math.hypot(dx, dy);
      if (!L || !w) continue;
      const nx = (-dy / L) * w, ny = (dx / L) * w;
      put(on, wind(polyPath(rotated([mm(3) + nx, mm(4) + ny, mm(5) + nx, mm(6) + ny, mm(5) - nx, mm(6) - ny, mm(3) - nx, mm(4) - ny], v[7]))));
    } else if (code === 21) {
      const w = mm(2) / 2, h = mm(3) / 2;
      if (w && h) put(on, wind(polyPath(rotated(rectPts(mm(4) - w, mm(5) - h, mm(4) + w, mm(5) + h), v[6]))));
    } else if (code === 22) {
      if (v[2] && v[3]) put(on, wind(polyPath(rotated(rectPts(mm(4), mm(5), mm(4) + mm(2), mm(5) + mm(3)), v[6]))));
    } else if (code === 4) {
      const n = Math.min(Math.round(v[2]), Math.floor((v.length - 3) / 2) - 1), pts = [];
      for (let i = 0; i < n; i++) pts.push(mm(3 + i * 2), mm(4 + i * 2));
      if (n > 2) put(on, wind(polyPath(rotated(pts, v[5 + n * 2]))));
    } else if (code === 5) {
      const n = Math.max(3, Math.min(64, Math.round(v[2]))), pts = [], r = mm(5) / 2;
      for (let i = 0; i < n; i++) pts.push(mm(3) + r * Math.cos((TAU * i) / n), mm(4) + r * Math.sin((TAU * i) / n));
      if (r > 0) put(on, polyPath(rotated(pts, v[6])));
    } else if (code === 6) {
      const x = mm(1), y = mm(2), t = mm(4), gap = mm(5), rings = Math.min(100, Math.round(v[6]));
      let r = mm(3) / 2;
      const [cx, cy] = rotated([x, y], v[9]);
      for (let i = 0; i < rings && r > 0; i++, r -= t + gap) put(true, ringPath(cx, cy, r, Math.max(0, r - t)));
      const w = mm(7) / 2, l = mm(8) / 2;
      if (w && l) {
        put(true, wind(polyPath(rotated(rectPts(x - l, y - w, x + l, y + w), v[9]))));
        put(true, wind(polyPath(rotated(rectPts(x - w, y - l, x + w, y + l), v[9]))));
      }
    } else if (code === 7) {
      const x = mm(1), y = mm(2), ro = mm(3) / 2, ri = mm(4) / 2, g = mm(5) / 2;
      if (!(ro > 0)) continue;
      const cross = (a, b) => toMulti(polyPath(rotated(rectPts(x - a, y - b, x + a, y + b), v[6])));
      const [cx, cy] = rotated([x, y], v[6]);
      const ring = toMulti(ringPath(cx, cy, ro, Math.max(0, ri)));
      put(true, fromMulti(g > 0 ? clipping.difference(ring, cross(ro * 1.1, g), cross(g, ro * 1.1)) : ring));
    }
  }
  if (shapes.every((s) => s.on)) return shapes.flatMap((s) => s.ops);
  if (pool.cutMs <= 0) return shapes.flatMap((s) => (s.on ? s.ops : []));
  let acc = [];
  const began = Date.now();
  for (const s of shapes) {
    if (Date.now() - began > pool.cutMs) break;
    if (!s.ops.length) continue;
    const m = toMulti(s.ops);
    if (s.on) acc = acc.length ? clip('union', acc, m) : m;
    else if (acc.length) acc = clip('difference', acc, m);
  }
  pool.cutMs -= Date.now() - began;
  return fromMulti(acc);
}

// ---- Apertures ---------------------------------------------------------

const num = (v) => String(+v.toFixed(3));

function standardAperture(shape, p, k) {
  const a = (p[0] || 0) * k, b = (p[1] === undefined ? p[0] || 0 : p[1]) * k;
  const holeOf = (d) => (d > 0 ? ringPath(0, 0, 1, (d * k) / 2).slice(4) : []); // just the hole
  if (shape === 'C') return { d: a, ops: a > 0 ? [OP.CIRCLE, 0, 0, a / 2, ...holeOf(p[1])] : [], label: `round ${num(a)} mm` };
  if (shape === 'R') return { ops: [...polyPath(rectPts(-a / 2, -b / 2, a / 2, b / 2)), ...holeOf(p[2])], label: `rectangle ${num(a)} × ${num(b)} mm` };
  if (shape === 'O') {
    const r = Math.min(a, b) / 2, l = Math.max(a, b) / 2 - r;
    const path = a >= b
      ? [OP.MOVE, -l, -r, OP.LINE, l, -r, OP.ARC, l, 0, r, -Math.PI / 2, Math.PI / 2, OP.LINE, -l, r, OP.ARC, -l, 0, r, Math.PI / 2, 1.5 * Math.PI, OP.CLOSE]
      : [OP.MOVE, r, -l, OP.LINE, r, l, OP.ARC, 0, l, r, 0, Math.PI, OP.LINE, -r, -l, OP.ARC, 0, -l, r, Math.PI, TAU, OP.CLOSE];
    return { ops: l < 1e-9 ? [OP.CIRCLE, 0, 0, r, ...holeOf(p[2])] : [...path, ...holeOf(p[2])], label: `oblong ${num(a)} × ${num(b)} mm` };
  }
  if (shape === 'P') {
    const n = Math.max(3, Math.min(64, Math.round(p[1] || 3))), rot = ((p[2] || 0) * Math.PI) / 180, pts = [];
    for (let i = 0; i < n; i++) pts.push((a / 2) * Math.cos(rot + (TAU * i) / n), (a / 2) * Math.sin(rot + (TAU * i) / n));
    return { ops: [...polyPath(pts), ...holeOf(p[3])], label: `${n}-sided ${num(a)} mm` };
  }
  return null;
}

// ---- The file ----------------------------------------------------------

const unescape = (s) => s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

export function parseGerber(text, opts = {}) {
  let out = new LayerBuilder(opts.limits);
  const root = out;
  const warnings = new Set();
  const attrs = Object.create(null); // keyed by names from the file
  let k = null;            // file unit in mm; null until the file says
  let fmt = { zeros: 'L', xi: 2, xd: 4, yi: 2, yd: 4 };
  let abs = true;
  const macros = new Map(), aps = new Map();
  const apAttr = Object.create(null), objAttr = Object.create(null);
  let ap = null, x = 0, y = 0, interp = 1, multi = true, dcode = 0, region = false;
  let dark = true, lt = { rot: 0, s: 1, mx: false, my: false };
  let contour = null;      // commands of the region outline being drawn
  let track = null;        // commands of the polyline being drawn
  let repeat = null;       // open step and repeat
  const blocks = [];       // open block apertures
  let net = 0, ref = 0, truncated = false, drew = false, format = false, sawRS274D = false;
  const unit = () => (k === null ? INCH : k);

  function refresh() {
    net = objAttr.N && objAttr.N[0] ? out.str(objAttr.N.filter(Boolean).join(', ')) : 0;
    const pin = objAttr.P, c = objAttr.C;
    ref = pin && pin[0] ? out.str(`${pin[0]} pin ${pin[1] || '?'}${pin[2] ? ` (${pin[2]})` : ''}`) : c && c[0] ? out.str(c[0]) : 0;
  }
  function endTrack() {
    if (!track) return;
    const t = track;
    track = null;
    if (t.length > 3) out.add(t, opsBox(t), { flags: F.STROKE | (dark ? F.DARK : 0), width: ap.d * lt.s, net, ref, ap: out.str(ap.label), fn: out.str(ap.fn) });
  }
  function endContour() {
    const c = contour;
    contour = null;
    if (!c || c.length < 9) return;
    c.push(OP.CLOSE);
    const path = wind(c);
    if (Math.abs(area(flatten(path, 0.05)[0].pts)) < 1e-9) return;
    out.add(path, opsBox(path), { flags: F.REGION | (dark ? F.DARK : 0), net, ref, fn: out.str(apAttr.AperFunction ? apAttr.AperFunction.join(', ') : '') });
  }
  // Interpolation from (x, y) to (nx, ny), appended to a path.
  function step(path, nx, ny, i, j) {
    if (interp === 1) { path.push(OP.LINE, nx, ny); return; }
    const ccw = interp === 3;
    let cx = x + i, cy = y + j;
    if (!multi) {
      // Single quadrant: the signs of I and J are missing, so take the centre
      // that gives an arc of at most 90° in the right direction.
      let best = Infinity;
      for (const sx of [1, -1]) for (const sy of [1, -1]) {
        const tx = x + sx * Math.abs(i), ty = y + sy * Math.abs(j);
        const sw = sweep(Math.atan2(y - ty, x - tx), Math.atan2(ny - ty, nx - tx), ccw);
        const err = Math.abs(Math.hypot(x - tx, y - ty) - Math.hypot(nx - tx, ny - ty));
        if (Math.abs(sw) <= Math.PI / 2 + 0.02 && err < best) { best = err; cx = tx; cy = ty; }
      }
      if (best === Infinity) { path.push(OP.LINE, nx, ny); return; }
    }
    const r = Math.hypot(x - cx, y - cy);
    if (r < 1e-7 || r > 1e6) { path.push(OP.LINE, nx, ny); return; }
    const a0 = Math.atan2(y - cy, x - cx);
    let sw = sweep(a0, Math.atan2(ny - cy, nx - cx), ccw);
    if (Math.hypot(nx - x, ny - y) < 1e-7) { if (!multi) return; sw = ccw ? TAU : -TAU; }
    path.push(OP.ARC, cx, cy, r, a0, a0 + sw);
    if (Math.hypot(nx - cx - r * Math.cos(a0 + sw), ny - cy - r * Math.sin(a0 + sw)) > 1e-5) path.push(OP.LINE, nx, ny);
  }
  function draw(nx, ny, i, j) {
    if (region) {
      if (!contour) contour = [OP.MOVE, x, y];
      step(contour, nx, ny, i, j);
    } else if (!ap) {
      warnings.add('Lines without an aperture were skipped');
    } else if (ap.d !== undefined) {
      if (!track) track = [OP.MOVE, x, y];
      step(track, nx, ny, i, j);
      if (track.length > 3000) { endTrack(); }
    } else if (ap.ops && ap.ops.length) {
      // A square or custom pen: each piece is the hull of the shape at both ends.
      const line = [OP.MOVE, x, y];
      step(line, nx, ny, i, j);
      const pen = flatten(shapeOf(ap).ops, 0.01).flatMap((f) => f.pts);
      const [{ pts }] = flatten(line, 0.02);
      for (let q = 2; q < pts.length; q += 2) {
        const both = [];
        for (let m = 0; m < pen.length; m += 2) both.push(pen[m] + pts[q - 2], pen[m + 1] + pts[q - 1], pen[m] + pts[q], pen[m + 1] + pts[q + 1]);
        const path = polyPath(hull(both));
        if (path.length > 7) out.add(path, opsBox(path), { flags: dark ? F.DARK : 0, net, ref, ap: out.str(ap.label), fn: out.str(ap.fn) });
      }
    }
  }
  function shapeOf(a) {
    if (!lt.rot && lt.s === 1 && !lt.mx && !lt.my) return a;
    const key = `${lt.rot},${lt.s},${lt.mx},${lt.my}`;
    a.variants = a.variants || new Map();
    if (!a.variants.has(key)) { const ops = transformOps(a.ops, lt); a.variants.set(key, { ops, box: opsBox(ops) }); }
    return a.variants.get(key);
  }
  function flash(nx, ny) {
    if (!ap) { warnings.add('Pads without an aperture were skipped'); return; }
    if (ap.block) { out.copy(ap.block, 0, ap.block.count, { ...lt, dx: nx, dy: ny }, { invert: !dark, net, ref }); return; }
    if (!ap.ops || !ap.ops.length) return;
    const s = shapeOf(ap);
    out.add(s.ops, s.box, { dx: nx, dy: ny, flags: F.FLASH | (dark ? F.DARK : 0), net, ref, ap: out.str(ap.label), fn: out.str(ap.fn) });
  }

  function coord(str, isY) {
    if (str.includes('.')) return parseFloat(str) * unit();
    const neg = str[0] === '-';
    let d = str.replace(/[^0-9]/g, '');
    const int = isY ? fmt.yi : fmt.xi, dec = isY ? fmt.yd : fmt.xd;
    if (fmt.zeros === 'T') d = d.padEnd(int + dec, '0');
    const v = (parseInt(d || '0', 10) / 10 ** dec) * unit();
    return neg ? -v : v;
  }

  function command(block) {
    const s = block.replace(/\s+/g, '');
    if (!s) return;
    if (/^G0?4/.test(s)) {
      // X2 attributes written as comments, for old readers.
      const m = /#@!\s*(T[FAOD].*)$/.exec(block);
      if (m) extended(m[1].trim());
      return;
    }
    let nx = null, ny = null, i = 0, j = 0, op = 0;
    const re = /([A-Z])([-+]?[0-9.]*)/g;
    let m;
    while ((m = re.exec(s))) {
      const c = m[1], v = m[2];
      if (c === 'G') {
        const g = parseInt(v, 10);
        if (g === 1 || g === 2 || g === 3) interp = g;
        else if (g === 36) { endTrack(); region = true; contour = null; } else if (g === 37) { endContour(); region = false; }
        else if (g === 74) multi = false; else if (g === 75) multi = true;
        else if (g === 70) k = INCH; else if (g === 71) k = 1;
        else if (g === 90) abs = true; else if (g === 91) abs = false;
        else if (g === 4) return;
      } else if (c === 'X') nx = coord(v, false); else if (c === 'Y') ny = coord(v, true);
      else if (c === 'I') i = coord(v, false); else if (c === 'J') j = coord(v, true);
      else if (c === 'D') {
        const d = parseInt(v, 10);
        if (d >= 10) {
          endTrack();
          ap = aps.get(d) || null;
          if (!ap) sawRS274D = true;
        } else op = d;
      } else if (c === 'M' && /^0?[02]$/.test(v)) { endTrack(); endContour(); return true; }
    }
    if (nx === null && ny === null && !op) return;
    if (nx === null && ny === null && op && op !== 3 && op !== 1) { dcode = op; if (op === 2) { endTrack(); if (region) endContour(); } return; }
    if (op) dcode = op;
    const tx = nx === null ? x : abs ? nx : x + nx, ty = ny === null ? y : abs ? ny : y + ny;
    drew = true;
    if (dcode === 1) draw(tx, ty, i, j);
    else if (dcode === 2) { endTrack(); if (region) endContour(); }
    else if (dcode === 3) { endTrack(); if (region) endContour(); else flash(tx, ty); }
    x = tx; y = ty;
    return false;
  }

  function closeRepeat() {
    endTrack();
    if (!repeat) return;
    const { nx, ny, dx, dy, from, builder } = repeat;
    repeat = null;
    if (builder !== out) return;
    const to = out.count;
    let left = MAX_REPEAT;
    for (let a = 0; a < nx; a++) for (let b = 0; b < ny; b++) {
      if (!a && !b) continue;
      if (left-- <= 0) { warnings.add('Very large step and repeat: not all copies are drawn'); return; }
      out.copy(out, from, to, { dx: a * dx, dy: b * dy });
    }
  }

  function extended(block, macroLines) {
    const s = block.trim();
    const code = s.slice(0, 2);
    const val = s.slice(2);
    if (code === 'TF' || code === 'TA' || code === 'TO') {
      const parts = val.split(',').map(unescape);
      const name = parts.shift().replace(/^\./, '');
      endTrack();
      (code === 'TF' ? attrs : code === 'TA' ? apAttr : objAttr)[name] = parts;
      if (code === 'TO') refresh();
      return;
    }
    if (code === 'TD') {
      endTrack();
      const name = val.replace(/^\./, '').trim();
      for (const o of [apAttr, objAttr]) for (const key of Object.keys(o)) if (!name || key === name) delete o[key];
      refresh();
      return;
    }
    const flat = s.replace(/\s+/g, '');
    if (code === 'FS') {
      format = true;
      const m = /^FS([LTD]?)([AI]?).*?X(\d)(\d)Y(\d)(\d)/.exec(flat);
      if (m) { fmt = { zeros: m[1] || 'L', xi: +m[3], xd: +m[4], yi: +m[5], yd: +m[6] }; abs = m[2] !== 'I'; } else warnings.add('Unreadable number format');
    } else if (code === 'MO') k = /MM/.test(flat) ? 1 : INCH;
    else if (code === 'AM') macros.set(flat.slice(2), macroLines || []);
    else if (code === 'AD') {
      const m = /^ADD(\d+)([^,]+),?(.*)$/.exec(flat);
      if (!m) return;
      const p = m[3] ? m[3].split('X').map((v) => parseFloat(v) || 0) : [];
      let a = standardAperture(m[2], p, unit());
      if (!a) {
        const mac = macros.get(m[2]);
        if (!mac) { warnings.add(`Unknown aperture shape ${m[2].slice(0, 40)}`); return; }
        let ops = [];
        try { ops = runMacro(mac, p, unit(), root.pool); if (root.pool.cutMs <= 0) warnings.add('Some pad shapes are too complex and drawn without their cut-outs'); } catch (_) { warnings.add(`Shape ${m[2].slice(0, 40)} could not be worked out`); }
        const b = ops.length ? opsBox(ops) : [0, 0, 0, 0];
        a = { ops, label: `${m[2].slice(0, 40)} ${num(b[2] - b[0])} × ${num(b[3] - b[1])} mm` };
      }
      a.box = a.ops.length ? opsBox(a.ops) : [0, 0, 0, 0];
      a.fn = apAttr.AperFunction ? apAttr.AperFunction.join(', ') : '';
      endTrack();
      aps.set(+m[1], a);
    } else if (code === 'LP') { endTrack(); dark = flat[2] !== 'C'; }
    else if (code === 'LM') { endTrack(); lt = { ...lt, mx: flat.slice(2).includes('X'), my: flat.slice(2).includes('Y') }; }
    else if (code === 'LR') { endTrack(); lt = { ...lt, rot: parseFloat(val) || 0 }; }
    else if (code === 'LS') { endTrack(); lt = { ...lt, s: parseFloat(val) || 1 }; }
    else if (code === 'SR') {
      closeRepeat();
      const n = (c) => { const m = new RegExp(`${c}([-\\d.]+)`).exec(flat.slice(2)); return m ? parseFloat(m[1]) : 0; };
      const nx = Math.max(1, Math.round(n('X') || 1)), ny = Math.max(1, Math.round(n('Y') || 1));
      if (nx * ny > 1) repeat = { nx, ny, dx: n('I') * unit(), dy: n('J') * unit(), from: out.count, builder: out };
    } else if (code === 'AB') {
      const m = /^ABD(\d+)/.exec(flat);
      endTrack();
      if (m) {
        if (blocks.length > 16) throw new TooComplex();
        blocks.push({ d: +m[1], parent: out });
        out = new LayerBuilder({ maxOps: root.maxOps, maxObjects: root.maxObjects, pool: root.pool });
        refresh();
      } else if (blocks.length) {
        const b = blocks.pop();
        aps.set(b.d, { block: out, label: 'block' });
        out = b.parent;
        refresh();
      }
    } else if (code === 'IP') { if (/NEG/.test(flat)) warnings.add('Negative image: drawn as positive'); }
    else if (code === 'IR' || code === 'SF' || code === 'MI' || code === 'OF') {
      if (!/^(IR0?|SFA1(\.0*)?B1(\.0*)?|MI(A0)?(B0)?|OF(A0?\.?0*)?(B0?\.?0*)?)$/.test(flat)) warnings.add(`${code} image transform ignored`);
    } else if (/^(IN|LN|AS|IC|IJ|IO|IF|OP|PF|KO)/.test(code)) { /* names and obsolete no-ops */ } else command(s);
  }

  const n = text.length;
  let i = 0, ended = false;
  try {
    while (i < n && !ended) {
      const c = text.charCodeAt(i);
      if (c <= 32) { i++; continue; }
      if (c === 37 /* % */) {
        let e = text.indexOf('%', i + 1);
        if (e < 0) e = n;
        const parts = text.slice(i + 1, e).split('*');
        if (/^\s*AM/.test(parts[0])) extended(parts[0].replace(/\s+/g, ''), parts.slice(1).filter((p) => p.trim()));
        else for (const p of parts) if (p.trim()) extended(p.replace(/[\r\n]+/g, ''));
        i = e + 1;
        continue;
      }
      let e = text.indexOf('*', i);
      if (e < 0) e = n;
      // A stray % before the next * means a missing *: don't swallow a command.
      ended = command(text.slice(i, e).replace(/[\r\n]+/g, '')) || false;
      i = e + 1;
    }
    endTrack();
    if (region) endContour();
    while (blocks.length) { const b = blocks.pop(); out = b.parent; }
    if (repeat) closeRepeat();
  } catch (e) {
    if (!(e instanceof TooComplex)) throw e;
    truncated = true;
    warnings.add(`Too complex for this screen: only the first ${root.count.toLocaleString('en-US')} shapes are drawn`);
  }
  if (!drew && !format && !aps.size && !Object.keys(attrs).length) throw new Error('This does not look like a Gerber file.');
  if (sawRS274D && !aps.size) throw new Error('This is an old RS-274D Gerber without its aperture list, so the shapes are unknown. Export it as RS-274X (embedded apertures).');
  return { kind: 'gerber', ...root.finish(), attrs, units: k === 1 ? 'mm' : 'in', warnings: [...warnings], truncated };
}

function sweep(a0, a1, ccw) {
  let d = a1 - a0;
  if (ccw) { while (d <= 1e-9) d += TAU; while (d > TAU + 1e-9) d -= TAU; } else { while (d >= -1e-9) d -= TAU; while (d < -TAU - 1e-9) d += TAU; }
  return d;
}
