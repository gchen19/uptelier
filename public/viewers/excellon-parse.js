// Excellon / NC drill -> the same flat geometry as a Gerber layer. Pure.
//
//   parseExcellon(text, { format }) -> layer plus
//     { kind: 'drill', tools: [{ id, d, holes, slots, plated }], plated, units,
//       certain, warnings, truncated }
//
// Drill files are the least standard part of a fabrication package: many say
// neither where the decimal point goes nor which zeros were dropped. `certain`
// is false when that had to be guessed; the board loader then tries the other
// readings and keeps the one that lands on the board.
import { LayerBuilder, OP, F, TooComplex, opsBox } from './pcb-geom.js';

const TAU = Math.PI * 2;
const INCH = 25.4;

export function looksLikeExcellon(text) {
  const head = text.slice(0, 20000);
  if (/%\s*(FS|MO|ADD|TF)/.test(head)) return false;
  if (/(^|\n)\s*M48\b/.test(head)) return true;
  if (/(^|\n);?\s*T\d+\s+Holesize/i.test(head)) return true;
  return /(^|\n)\s*T\d+/.test(head) && /(^|\n)\s*(G0\d)?[XY][-+]?[\d.]+(Y[-+]?[\d.]+)?\s*(\r|\n|$)/.test(head) && /(^|\n)\s*%\s*(\r|\n)/.test(head);
}

// format: { int, dec, zeros: 'L' (leading kept) | 'T' (trailing kept) }
const reading = (digits, f) => (f.zeros === 'L' ? parseInt(digits.padEnd(f.int + f.dec, '0'), 10) : parseInt(digits, 10)) / 10 ** f.dec;

export function parseExcellon(text, opts = {}) {
  const out = new LayerBuilder(opts.limits);
  const warnings = new Set();
  const tools = new Map();
  const attrs = {};
  let k = 0;               // file unit in mm, 0 until known
  let zeros = null, digits = null, said = false;
  let header = false, sawHeader = false;
  let tool = null, plated = null, sectionPlated = null, holeAttr = '';
  let x = 0, y = 0, ox = 0, oy = 0, abs = true, routing = false, down = false, interp = 1;
  let track = null, trackTool = null, lastHole = null, any = false, decimals = false, whole = false;
  let truncated = false;
  const noPen = !/M15/i.test(text); // some writers route with G00/G01 alone

  const fmt = () => {
    if (opts.format) return opts.format;
    const d = digits || (k === 1 ? [3, 3] : [2, 4]);
    return { int: d[0], dec: d[1], zeros: zeros || 'T' };
  };
  const unit = () => k || INCH;
  function coord(s) {
    if (s.includes('.')) { decimals = true; return parseFloat(s) * unit(); }
    whole = true;
    const v = reading(s.replace(/[^0-9]/g, '') || '0', fmt()) * unit();
    return s[0] === '-' ? -v : v;
  }
  const toolFor = (id) => {
    if (!tools.has(id)) tools.set(id, { id, d: 0, holes: 0, slots: 0, plated: null });
    return tools.get(id);
  };
  const isPlated = (t) => (t.plated !== null ? t.plated : plated);
  const label = (t) => `T${t.id} · ${t.d ? `${+t.d.toFixed(3)} mm` : 'size unknown'}`;
  const fn = (t) => { const p = isPlated(t); return `${p === true ? 'plated' : p === false ? 'non-plated' : ''}${t.what ? ` ${t.what}` : ''}`.trim(); };
  const props = (t, flags) => ({ flags: F.DARK | flags, ap: out.str(label(t)), fn: out.str(fn(t)) });

  function hole(hx, hy) {
    if (!tool) { tool = toolFor(0); warnings.add('Holes without a tool are drawn small'); }
    any = true;
    tool.holes++;
    lastHole = [hx, hy];
    const list = [OP.CIRCLE, hx, hy, (tool.d || 0.3) / 2];
    out.add(list, opsBox(list), props(tool, F.FLASH));
  }
  function slot(list, t = tool) {
    if (!t) { t = tool = toolFor(0); }
    any = true;
    t.slots++;
    out.add(list, opsBox(list), { ...props(t, F.STROKE), width: t.d || 0.3 });
  }
  function endTrack() { if (track && track.length > 3) slot(track, trackTool); track = null; }

  function comment(c) {
    let m;
    if ((m = /FILE_FORMAT\s*=\s*(\d)\s*:\s*(\d)/i.exec(c))) { digits = [+m[1], +m[2]]; said = true; }
    else if ((m = /^\s*FORMAT\s*=\s*\{([-\d]):([-\d])\/\s*(\w+)\s*\/\s*(\w+)\s*\/\s*([^}]*)\}/i.exec(c))) {
      if (m[1] !== '-') { digits = [+m[1], +m[2]]; said = true; }
      if (/^(metric|mm)/i.test(m[4])) k = k || 1; else if (/^inch/i.test(m[4])) k = k || INCH;
      if (/suppress leading/i.test(m[5])) zeros = 'T'; else if (/suppress trailing/i.test(m[5])) zeros = 'L';
    } else if ((m = /^\s*Format\s*:\s*(\d)\.(\d)\s*\/\s*\w+\s*\/\s*(\w+)\s*\/\s*(\w+)/i.exec(c))) {
      // Mentor/Siemens: "2.4 / Absolute / Inch / Trailing" names the zeros left out.
      digits = [+m[1], +m[2]]; said = true;
      if (!k) k = /MM|metric/i.test(m[3]) ? 1 : INCH;
      if (!zeros) zeros = /^trailing/i.test(m[4]) ? 'L' : 'T';
    } else if ((m = /^\s*TYPE\s*=\s*(NON_?)?PLATED/i.exec(c))) sectionPlated = !m[1];
    else if ((m = /T(\d+)\s+Holesize\s+\d+\.?\s*=\s*([\d.]+)\s.*?(NON_?PLATED|PLATED)?\s*(MILS?|MM|INCH|INCHES)\b/i.exec(c))) {
      const t = toolFor(+m[1]);
      const u = /^MM/i.test(m[4]) ? 1 : /^INCH/i.test(m[4]) ? INCH : INCH / 1000;
      if (!t.d) t.d = parseFloat(m[2]) * u;
      if (m[3]) t.plated = !/^NON/i.test(m[3]);
      if (!k) k = u === 1 ? 1 : INCH;
    } else if ((m = /#@!\s*TF\.FileFunction,(.*)$/.exec(c))) {
      attrs.FileFunction = m[1].split(',');
      plated = /^Plated/i.test(m[1]) ? true : /^NonPlated/i.test(m[1]) ? false : null;
    } else if ((m = /#@!\s*TA\.AperFunction,(.*)$/.exec(c))) holeAttr = m[1];
    else if (/#@!\s*TD/.test(c)) holeAttr = '';
    else if (/Contents:.*Non-Plated/i.test(c)) plated = false;
    else if (/Contents:.*\bPlated/i.test(c)) plated = true;
  }

  function units(line) {
    const m = /^(METRIC|INCH|M71|M72)\b(.*)$/.exec(line);
    if (!m) return false;
    k = m[1] === 'METRIC' || m[1] === 'M71' ? 1 : INCH;
    if (/\bLZ\b/.test(m[2])) zeros = 'L'; else if (/\bTZ\b/.test(m[2])) zeros = 'T';
    const f = /\b(0+)\.(0+)\b/.exec(m[2]);
    if (f) { digits = [f[1].length, f[2].length]; said = true; }
    return true;
  }

  function toolLine(line) {
    const m = /^T(\d+)(.*)$/.exec(line);
    if (!m) return false;
    // T0123 selects tool 01 with offset 23 in some dialects; plain T01 is usual.
    const id = +(m[1].length > 3 ? m[1].slice(0, m[1].length - 2) : m[1]);
    const c = /C([-+]?[\d.]+)/.exec(m[2]);
    if (c) {
      const t = toolFor(id);
      let d = parseFloat(c[1]);
      if (!c[1].includes('.') && d > 20) d /= k === 1 ? 1000 : 10000; // written without its point
      t.d = Math.abs(d) * unit();
      if (sectionPlated !== null) t.plated = sectionPlated;
      if (holeAttr) { t.plated = /^NonPlated/i.test(holeAttr) ? false : /^Plated/i.test(holeAttr) ? true : t.plated; t.what = holeAttr.split(',').slice(2).join(' '); }
      if (header) return true;
    } else if (header && sawHeader && !/^\s*$/.test(m[2])) return true;
    endTrack();
    if (id === 0) { tool = null; return true; }
    if (!tools.has(id)) warnings.add(`Tool T${id} has no size`);
    tool = toolFor(id);
    return true;
  }

  function move(nx, ny, words) {
    if (interp === 1 || nx === null) { track.push(OP.LINE, nx, ny); return; }
    const ccw = interp === 3;
    let cx, cy, r;
    if (words.A !== undefined) {
      r = coord(words.A);
      const mx = (x + nx) / 2, my = (y + ny) / 2, d = Math.hypot(nx - x, ny - y);
      const h = Math.sqrt(Math.max(0, r * r - (d * d) / 4)) * (ccw ? 1 : -1);
      if (!d) return;
      cx = mx - ((ny - y) / d) * h; cy = my + ((nx - x) / d) * h;
      r = Math.hypot(x - cx, y - cy);
    } else {
      cx = x + (words.I ? coord(words.I) : 0); cy = y + (words.J ? coord(words.J) : 0);
      r = Math.hypot(x - cx, y - cy);
    }
    if (!(r > 1e-6)) { track.push(OP.LINE, nx, ny); return; }
    const a0 = Math.atan2(y - cy, x - cx);
    let sw = Math.atan2(ny - cy, nx - cx) - a0;
    if (ccw) { while (sw <= 1e-9) sw += TAU; } else { while (sw >= -1e-9) sw -= TAU; }
    track.push(OP.ARC, cx, cy, r, a0, a0 + sw);
  }

  function body(line) {
    const words = {};
    let g = null, g2 = null;
    const re = /([A-Z])([-+]?[\d.]*)/g;
    let m;
    // G85 joins the two ends of a slot: X1Y1G85X2Y2.
    const slotAt = /G85/.exec(line);
    if (slotAt) {
      const end = (s, from) => {
        const w = {};
        for (const q of s.matchAll(/([XY])([-+]?[\d.]+)/g)) w[q[1]] = q[2];
        const a = w.X === undefined ? from[0] : coord(w.X) + (abs ? ox : from[0]);
        const b = w.Y === undefined ? from[1] : coord(w.Y) + (abs ? oy : from[1]);
        return [a, b];
      };
      const a = end(line.slice(0, slotAt.index), [x, y]), b = end(line.slice(slotAt.index + 3), a);
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6) hole(a[0], a[1]); else slot([OP.MOVE, ...a, OP.LINE, ...b]);
      [x, y] = b;
      return;
    }
    while ((m = re.exec(line))) {
      if (m[1] === 'G') { if (g === null) g = parseInt(m[2], 10); else g2 = parseInt(m[2], 10); } else if (words[m[1]] === undefined) words[m[1]] = m[2];
    }
    for (const c of [g, g2]) {
      if (c === null) continue;
      if (c === 0) { endTrack(); routing = true; down = false; interp = 1; } else if (c === 1) interp = 1;
      else if (c === 2 || c === 3) interp = c; else if (c === 5 || c === 81) { endTrack(); routing = false; }
      else if (c === 90) abs = true; else if (c === 91) abs = false;
      else if (c === 93) { ox = words.X ? coord(words.X) : 0; oy = words.Y ? coord(words.Y) : 0; return; }
      else if (c === 71) k = 1; else if (c === 70) k = INCH;
      else if (c === 32 || c === 33) { return; }
    }
    if (words.R !== undefined && lastHole && /^R\d+/.test(line)) {
      const times = Math.min(5000, parseInt(words.R, 10) || 0), dx = words.X ? coord(words.X) : 0, dy = words.Y ? coord(words.Y) : 0;
      const [hx, hy] = lastHole;
      for (let q = 1; q <= times; q++) hole(hx + dx * q, hy + dy * q);
      x = hx + dx * times; y = hy + dy * times;
      return;
    }
    if (words.X === undefined && words.Y === undefined) return;
    const nx = words.X === undefined ? x : coord(words.X) + (abs ? ox : x);
    const ny = words.Y === undefined ? y : coord(words.Y) + (abs ? oy : y);
    if (!routing) hole(nx, ny);
    else if (down || (noPen && g !== 0)) {
      if (!track) { track = [OP.MOVE, x, y]; trackTool = tool || (tool = toolFor(0)); }
      move(nx, ny, words);
      if (track.length > 3000) endTrack();
    }
    x = nx; y = ny;
  }

  try {
    let i = 0;
    const n = text.length;
    while (i < n) {
      let e = text.indexOf('\n', i);
      if (e < 0) e = n;
      let line = text.slice(i, e).trim();
      i = e + 1;
      if (!line) continue;
      const sc = line.indexOf(';');
      if (sc >= 0) { comment(line.slice(sc + 1)); line = line.slice(0, sc).trim(); if (!line) continue; }
      if (line[0] === '(') continue;
      line = line.toUpperCase();
      if (line === 'M48') { header = sawHeader = true; continue; }
      if (line === '%' || line === 'M95') { header = false; continue; }
      if (units(line)) continue;
      if (line === 'ICI' || line === 'ICI,ON') { abs = false; continue; }
      if (toolLine(line)) continue;
      if (header) continue;
      const mm = /^M(\d+)/.exec(line);
      if (mm) {
        const c = +mm[1];
        if (c === 30 || c === 0) break;
        if (c === 15) { down = true; routing = true; } else if (c === 16 || c === 17) { endTrack(); down = false; } else if (c === 71) k = 1; else if (c === 72) k = INCH;
        else if (c === 2 || c === 1 || c === 25) warnings.add('Repeated patterns (M02) are drawn once');
        continue;
      }
      body(line);
    }
    endTrack();
  } catch (e) {
    if (!(e instanceof TooComplex)) throw e;
    truncated = true;
    warnings.add('Too many holes to draw them all');
  }
  // A board without (say) non-plated holes still gets that file, with a header
  // and nothing in it: an empty layer, not a mistake.
  if (!any && !tools.size && !sawHeader) throw new Error('This does not look like a drill file.');
  const list = [...tools.values()].filter((t) => t.holes || t.slots).sort((a, b) => a.d - b.d)
    .map((t) => ({ id: t.id, d: t.d, holes: t.holes, slots: t.slots, plated: isPlated(t) }));
  if (list.some((t) => !t.d)) warnings.add('Some tools have no diameter in the file; their holes are drawn at 0.3 mm');
  return {
    kind: 'drill', ...out.finish(), attrs, tools: list, plated, units: k === 1 ? 'mm' : 'in',
    empty: !any, certain: !whole || decimals || (said && zeros !== null), warnings: [...warnings], truncated,
    format: fmt(),
  };
}

// The readings worth trying when a file does not say which one it uses.
export const FORMATS = {
  mm: [[3, 3, 'T'], [3, 3, 'L'], [4, 2, 'T'], [4, 2, 'L'], [3, 2, 'T'], [3, 2, 'L'], [4, 3, 'T'], [4, 4, 'T'], [4, 4, 'L'], [2, 4, 'T'], [5, 1, 'T']],
  in: [[2, 4, 'T'], [2, 4, 'L'], [2, 5, 'T'], [2, 5, 'L'], [3, 5, 'T'], [3, 5, 'L'], [2, 3, 'T'], [2, 3, 'L'], [3, 3, 'T'], [2, 6, 'T']],
};

// Parse, and when the number format was a guess, pick the reading whose holes
// fall on the board best.
export function parseExcellonFor(text, board, opts = {}) {
  const first = parseExcellon(text, opts);
  if (first.certain || !board || !first.bounds) return first;
  const score = (l) => {
    const b = l.bounds;
    if (!b) return -1;
    const m = Math.max(1, (board[2] - board[0]) * 0.02);
    // Nearly all holes must be on the board, and they should use its width.
    let inside = 0;
    for (let q = 0; q < l.count; q++) {
      const cx = (l.nums[q * 5] + l.nums[q * 5 + 2]) / 2, cy = (l.nums[q * 5 + 1] + l.nums[q * 5 + 3]) / 2;
      if (cx >= board[0] - m && cx <= board[2] + m && cy >= board[1] - m && cy <= board[3] + m) inside++;
    }
    const spread = Math.min(1, Math.max((b[2] - b[0]) / (board[2] - board[0] || 1), (b[3] - b[1]) / (board[3] - board[1] || 1)));
    return inside / l.count + spread * 0.5;
  };
  let best = first, bestScore = score(first);
  if (bestScore > 1.2) return first;
  for (const [int, dec, zeros] of FORMATS[first.units]) {
    const l = parseExcellon(text, { ...opts, format: { int, dec, zeros } });
    const s = score(l);
    if (s > bestScore + 0.05) { best = l; bestScore = s; }
  }
  if (best !== first) best.warnings.push('The drill file does not say its number format; it was matched to the board');
  return best;
}
