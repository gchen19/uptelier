// G-code -> toolpath segments, for CNC (RS-274: canned cycles, G20, planes, R
// arcs) and 3D printing (extrusion, feature comments, layers). Works on bytes,
// not split strings: a print of half a million lines is one pass of a second or
// so on a phone. No DOM; runs in gcode-worker.js and in node tests.

// What a segment is. The viewer colours by these.
export const KIND = { rapid: 0, cut: 1, plunge: 2, outer: 3, inner: 4, skin: 5, infill: 6, support: 7, extrude: 8, aside: 9 };
export const RAPID_RATE = 5000; // mm/min, for the time estimate; machines differ

// Slicers name what they are printing in a comment: ;TYPE:WALL-OUTER (Cura),
// ;TYPE:Perimeter (PrusaSlicer, SuperSlicer), ; FEATURE: Outer wall (Bambu, Orca).
export function featureKind(name) {
  const n = name.toLowerCase();
  if (/skirt|brim|prime|purge|wipe tower|custom/.test(n)) return KIND.aside; // printed, but not the part
  if (/support/.test(n)) return KIND.support;
  if (/outer|external|overhang/.test(n)) return KIND.outer;
  if (/inner|perimeter|wall/.test(n)) return KIND.inner;
  if (/skin|solid|top|bottom|bridge|ironing/.test(n)) return KIND.skin;
  if (/fill|sparse/.test(n)) return KIND.infill;
  return KIND.extrude;
}

class Grow {
  constructor(T, n = 4096) { this.a = new T(n); this.n = 0; }
  room(k) {
    if (this.n + k <= this.a.length) return;
    const b = new this.a.constructor(Math.max(this.a.length * 2, this.n + k));
    b.set(this.a);
    this.a = b;
  }
  push(v) { if (this.n === this.a.length) this.room(1); this.a[this.n++] = v; }
  done() { return this.a.slice(0, this.n); }
}

const AX = { X: 0, Y: 1, Z: 2 };
// Plane axes [a, b, along], right-handed, so clockwise means the same in each.
const PLANES = { 17: [0, 1, 2], 18: [2, 0, 1], 19: [1, 2, 0] };
const TEXT_M = new Set([117, 118, 23, 28, 32, 36, 98, 550, 587]); // the rest of the line is words

export function parseGcode(bytes, { maxSegments = 2.5e6, onProgress = null } = {}) {
  const pos = new Grow(Float32Array, 6 * 4096), kinds = new Grow(Uint8Array), lines = new Grow(Uint32Array), offs = new Grow(Uint32Array), times = new Grow(Float32Array);
  const p = [0, 0, 0];             // where the tool is, in mm, as drawn
  const off = [0, 0, 0];           // G92: drawn = programmed + off
  const known = [false, false, false];
  let e = 0, eAbs = true, abs = true, arcAbs = false, unit = 1, plane = 17, motion = -1, feedMode = 94, retractR = false;
  let feed = 0, speed = 0, time = 0, cycle = null, feature = -1;
  let truncated = false, extruding = 0, firstBead = -1, owed = 0;
  const s = {
    lines: 0, moves: 0, arcs: 0, holes: 0, inch: false, metric: false, tools: [], tool: null, feeds: [Infinity, 0], speeds: [Infinity, 0],
    cut: 0, rapid: 0, slicerTime: 0, filament: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity],
    skipped: { variables: 0, subprograms: 0, splines: 0, badArcs: 0, compensation: false },
  };
  const layerMarks = [];           // from slicer comments: segment index
  let line = 0, at = 0;

  const segment = (x, y, z, kind, rate) => {
    const d = Math.hypot(x - p[0], y - p[1], z - p[2]);
    // Until X and Y have been given, the tool comes from nowhere: draw nothing.
    if (d > 0 && known[0] && known[1]) {
      if (kinds.n >= maxSegments) { truncated = true; return; }
      time += rate > 0 ? (d / rate) * 60 : 0;
      pos.room(6);
      const a = pos.a, n = pos.n;
      a[n] = p[0]; a[n + 1] = p[1]; a[n + 2] = known[2] ? p[2] : z; a[n + 3] = x; a[n + 4] = y; a[n + 5] = z;
      pos.n += 6;
      kinds.push(kind); lines.push(line); offs.push(at); times.push(time);
      if (kind === KIND.rapid) s.rapid += d; else {
        s.cut += d;
        for (let k = 0; k < 3; k++) {
          const v = k === 0 ? x : k === 1 ? y : z, w = k === 2 && !known[2] ? z : p[k];
          if (Math.min(v, w) < s.min[k]) s.min[k] = Math.min(v, w);
          if (Math.max(v, w) > s.max[k]) s.max[k] = Math.max(v, w);
        }
      }
    }
    p[0] = x; p[1] = y; p[2] = z;
  };
  const rate = (len) => {
    if (feedMode === 93) return feed > 0 ? len * feed : 0; // moves per minute
    if (feedMode === 95) return feed * speed;
    return feed;
  };

  // Words of the current line.
  const W = new Float64Array(26), has = new Uint8Array(26);
  let gs = [], ms = [];
  const w = (c) => W[c.charCodeAt(0) - 65];
  const got = (c) => has[c.charCodeAt(0) - 65] === 1;

  const target = (rel) => {
    const t = [p[0], p[1], p[2]];
    for (const c of ['X', 'Y', 'Z']) {
      if (!got(c)) continue;
      const k = AX[c], v = w(c) * unit;
      t[k] = rel ? p[k] + v : v + off[k];
    }
    return t;
  };
  const settle = () => { for (const c of ['X', 'Y', 'Z']) if (got(c)) known[AX[c]] = true; };

  function arc(cw) {
    const [a, b, c] = PLANES[plane];
    const ij = ['I', 'J', 'K'];
    const t = target(!abs);
    if (!known[a] || !known[b]) { for (let k = 0; k < 3; k++) p[k] = t[k]; settle(); return; }
    let ca, cb;
    const sa = p[a], sb = p[b], ea = t[a], eb = t[b];
    if (got('R') && !got(ij[a]) && !got(ij[b])) {
      const r = w('R') * unit, dx = ea - sa, dy = eb - sb, q = Math.hypot(dx, dy);
      if (q === 0) { s.skipped.badArcs++; return; }
      let h2 = r * r - (q * q) / 4;
      if (h2 < 0) { if (h2 < -1e-2 * r * r - 1e-4) s.skipped.badArcs++; h2 = 0; }
      // The centre is to the right of the chord for a short clockwise arc.
      const h = Math.sqrt(h2) * ((cw ? 1 : -1) * (r < 0 ? -1 : 1)) / q;
      ca = sa + dx / 2 + dy * h; cb = sb + dy / 2 - dx * h;
    } else if (got(ij[a]) || got(ij[b])) {
      const i = (got(ij[a]) ? w(ij[a]) : 0) * unit, j = (got(ij[b]) ? w(ij[b]) : 0) * unit;
      ca = arcAbs ? i + off[a] : sa + i; cb = arcAbs ? j + off[b] : sb + j;
    } else { s.skipped.badArcs++; segment(t[0], t[1], t[2], KIND.cut, feed); settle(); return; }
    const r = Math.hypot(sa - ca, sb - cb), r1 = Math.hypot(ea - ca, eb - cb);
    if (Math.abs(r - r1) > Math.max(0.05, r * 0.02)) s.skipped.badArcs++;
    const a0 = Math.atan2(sb - cb, sa - ca), a1 = Math.atan2(eb - cb, ea - ca);
    let sweep = a1 - a0;
    const same = Math.hypot(ea - sa, eb - sb) < 1e-6 * Math.max(1, r);
    if (same) sweep = cw ? -2 * Math.PI : 2 * Math.PI;
    else if (cw) { while (sweep >= -1e-12) sweep -= 2 * Math.PI; } else while (sweep <= 1e-12) sweep += 2 * Math.PI;
    if (got('P') && w('P') > 1) sweep += (cw ? -2 : 2) * Math.PI * (Math.min(1000, Math.floor(w('P'))) - 1);
    const step = 2 * Math.acos(Math.max(0, 1 - Math.max(0.004, r * 4e-4) / Math.max(r, 1e-9))) || 0.1;
    const n = Math.max(1, Math.min(20000, Math.ceil(Math.abs(sweep) / Math.max(step, 0.03))));
    const len = Math.hypot(sweep * r, t[c] - p[c]);
    const kind = moveKind(true), f = rate(len), c0 = p[c], q = [0, 0, 0];
    known[c] = true;
    for (let i = 1; i <= n; i++) {
      const k = i / n, an = a0 + sweep * k, rr = r + (r1 - r) * k; // tolerates a sloppy radius
      q[a] = i === n ? ea : ca + rr * Math.cos(an); q[b] = i === n ? eb : cb + rr * Math.sin(an); q[c] = c0 + (t[c] - c0) * k;
      segment(q[0], q[1], q[2], kind, f);
    }
    s.arcs++;
  }

  // An extruding move is part of the print; a feed move with no E is travel
  // there, and a cut on a mill.
  let de = 0;
  const moveKind = (xy, dz = 0) => {
    if (de > 0 && xy) { if (!extruding++) firstBead = kinds.n; return feature >= 0 ? feature : KIND.extrude; }
    if (extruding && de <= 0) return KIND.rapid;
    return !xy && dz < 0 ? KIND.plunge : KIND.cut;
  };

  function drill(g) {
    if (!cycle) cycle = { from: known[2] ? p[2] : null, z: null, r: null };
    const c = cycle;
    if (got('R')) c.r = w('R') * unit;
    if (got('Z')) c.z = w('Z') * unit;
    if (c.z === null) return;
    const rel = !abs;
    const from = c.from === null ? (c.r === null ? 0 : c.r + (rel ? 0 : off[2])) : c.from;
    const R = c.r === null ? from : rel ? from + c.r : c.r + off[2];
    const Z = rel ? R + c.z : c.z + off[2];
    const times = got('L') || got('K') ? Math.max(0, Math.min(1000, Math.floor(got('L') ? w('L') : w('K')))) : 1;
    const zWord = got('Z');
    has[25] = 0; // Z is the depth here, not where to go
    for (let i = 0; i < times; i++) {
      const t = target(rel);
      settle();
      if (!known[2]) { p[2] = from; known[2] = true; }
      if (p[2] < R) segment(p[0], p[1], R, KIND.rapid, RAPID_RATE);
      segment(t[0], t[1], p[2], KIND.rapid, RAPID_RATE);
      segment(t[0], t[1], R, KIND.rapid, RAPID_RATE);
      segment(t[0], t[1], Z, KIND.plunge, rate(Math.abs(R - Z)));
      if ((g === 82 || g === 89 || g === 88) && got('P')) time += dwell(w('P'));
      const up = retractR ? R : Math.max(R, from);
      if (g === 85 || g === 89 || g === 84 || g === 74) segment(t[0], t[1], R, KIND.plunge, rate(Math.abs(R - Z)));
      segment(t[0], t[1], up, KIND.rapid, RAPID_RATE);
      s.holes++;
      if (!rel) break;
    }
    if (zWord) has[25] = 1;
  }
  const dwell = (v) => (extruding || v >= 100 ? v / 1000 : v); // ms on printers and Fanuc, else seconds

  function run() {
    let go = -1, still = false, g53 = false;
    for (const m of ms) {
      if (m === 82) eAbs = true; else if (m === 83) eAbs = false;
      else if (m === 98 && !extruding) s.skipped.subprograms++;
    }
    if (got('F')) { feed = W[5] * (feedMode === 93 ? 1 : unit); }
    if (got('S')) speed = W[18];
    if (got('T') && s.tool !== W[19]) { s.tool = W[19]; if (!s.tools.includes(W[19]) && s.tools.length < 50) s.tools.push(W[19]); }
    if (gs.includes(91)) abs = false; else if (gs.includes(90)) abs = true; // before a G28 on the same line
    for (const g of gs) {
      if (g === 0 || g === 1 || g === 2 || g === 3) { motion = go = g; cycle = null; } else if (g === 20 || g === 70) { if (got('F') && unit === 1) feed *= 25.4; unit = 25.4; s.inch = true; } else if (g === 21 || g === 71) { unit = 1; s.metric = true; } else if (g === 17 || g === 18 || g === 19) plane = g;
      else if (g === 90.1) arcAbs = true; else if (g === 91.1) arcAbs = false;
      else if (g === 80) { motion = -1; cycle = null; } else if (g === 98) retractR = false; else if (g === 99) retractR = true;
      else if (g === 93 || g === 94 || g === 95) { feedMode = g; if (got('F')) feed = W[5] * (g === 93 ? 1 : unit); } else if ((g >= 81 && g <= 89) || g === 73 || g === 74 || g === 76) { if (motion !== g) cycle = null; motion = go = g; } else if (g === 4) { still = true; time += got('S') && !got('P') ? W[18] : got('P') ? dwell(W[15]) : 0; if (got('S')) speed = 0; } else if (g === 92) {
        still = true;
        for (const c of ['X', 'Y', 'Z']) if (got(c)) { const k = AX[c]; if (known[k]) off[k] = p[k] - w(c) * unit; else { p[k] = w(c) * unit; known[k] = true; } }
        if (got('E')) e = W[4];
      } else if (g === 28 || g === 30) {
        still = true;
        const named = ['X', 'Y', 'Z'].filter(got);
        // "G28 X0" on a mill passes through X0 on the way to a place only the
        // machine knows; bare "G28" on a printer is the origin.
        for (const c of ['X', 'Y', 'Z']) if (!named.length || got(c)) { const k = AX[c]; if (named.length && !extruding && abs === false) known[k] = false; else { p[k] = 0; off[k] = 0; known[k] = true; } }
      } else if (g === 53) g53 = true;
      else if (g === 10 || g === 29) still = true;
      else if (g === 5 || g === 5.1 || g === 6.2) { s.skipped.splines++; still = false; go = motion = 1; } else if (g === 41 || g === 42) s.skipped.compensation = true;
    }
    const axes = got('X') || got('Y') || got('Z');
    if (got('E')) {
      const v = W[4], rel = !eAbs || !abs;
      de = rel ? v : v - e;
      e = rel ? e + v : v;
      // What comes back after a retraction was counted when it first went out.
      owed -= de;
      if (owed < 0) { s.filament -= owed; owed = 0; }
    } else de = 0;
    if (still) return;
    if (g53) { for (const c of ['X', 'Y', 'Z']) if (got(c)) known[AX[c]] = false; return; }
    const mode = go >= 0 ? go : motion;
    if (mode >= 73) { if (axes) { motion = mode; drill(mode); s.moves++; } return; }
    if (mode < 0) return;
    if (mode >= 2) { if (axes || got('I') || got('J') || got('K')) { arc(mode === 2); s.moves++; settle(); } return; }
    if (!axes) return;
    s.moves++;
    const t = target(!abs), xy = t[0] !== p[0] || t[1] !== p[1];
    // Relative moves from an unknown place start at the origin.
    if (!abs) for (let k = 0; k < 3; k++) known[k] = true;
    if (mode === 0 && de <= 0) segment(t[0], t[1], t[2], KIND.rapid, extruding && feed ? feed : RAPID_RATE);
    else {
      if (feed > 0) { if (feed < s.feeds[0]) s.feeds[0] = feed; if (feed > s.feeds[1]) s.feeds[1] = feed; }
      if (speed > 0 && !extruding) { if (speed < s.speeds[0]) s.speeds[0] = speed; if (speed > s.speeds[1]) s.speeds[1] = speed; }
      segment(t[0], t[1], t[2], moveKind(xy, t[2] - p[2]), rate(Math.hypot(t[0] - p[0], t[1] - p[1], t[2] - p[2])));
    }
    settle();
  }

  function comment(from, to) {
    let i = from;
    while (i < to && bytes[i] === 32) i++;
    if (i >= to) return;
    // TYPE, LAYER, FEATURE, CHANGE, estimated, model, total: skip the rest fast.
    if ('TLFCMemt'.indexOf(String.fromCharCode(bytes[i])) < 0) return;
    let t = '';
    for (let k = i; k < Math.min(to, i + 90); k++) t += String.fromCharCode(bytes[k]);
    let m;
    if ((m = /^(?:TYPE|FEATURE):\s*(.+)/.exec(t))) feature = featureKind(m[1]);
    else if (/^(LAYER:|LAYER_CHANGE|CHANGE_LAYER)/.test(t)) layerMarks.push(kinds.n);
    else if ((m = /^TIME:(\d+)/.exec(t))) s.slicerTime = Number(m[1]);
    else if ((m = /^estimated printing time.*=\s*(.+)/.exec(t)) && !s.slicerTime) s.slicerTime = duration(m[1]);
    else if ((m = /^(?:Model )?(?:model printing time|total estimated time):\s*([^;]+)/i.exec(t)) && !s.slicerTime) s.slicerTime = duration(m[1]);
  }

  const n = bytes.length;
  // Prusa's binary G-code, or any other binary with the wrong extension: random
  // bytes would come out as a tangle of moves.
  for (let k = 0; k < Math.min(n, 4096); k++) if (bytes[k] === 0) throw new Error(bytes[0] === 71 && bytes[1] === 67 && bytes[2] === 68 && bytes[3] === 69 ? 'it is binary G-code; export it as plain text' : 'it is a binary file, not a text program');
  let i = 0;
  while (i < n && !truncated) {
    at = i;
    line++;
    gs = []; ms = [];
    has.fill(0);
    let bad = false, first = true;
    for (; i < n; i++) {
      let c = bytes[i];
      if (c === 10 || c === 13) break;
      if (c === 32 || c === 9 || c === 47 || c === 37) continue; // space, tab, / and %
      if (c === 59) { // ; to the end of the line
        let j = i + 1;
        while (j < n && bytes[j] !== 10 && bytes[j] !== 13) j++;
        comment(i + 1, j);
        i = j;
        break;
      }
      if (c === 40) { let j = i + 1; while (j < n && bytes[j] !== 41 && bytes[j] !== 10 && bytes[j] !== 13) j++; comment(i + 1, j); i = bytes[j] === 41 ? j : j - 1; continue; }
      if (c === 42) { while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++; break; } // *checksum
      if (c >= 97 && c <= 122) c -= 32;
      if (c < 65 || c > 90) { if (c === 35 || c === 91) bad = true; continue; }
      const nx = bytes[i + 1];
      if (first && ((nx >= 65 && nx <= 90) || (nx >= 97 && nx <= 122))) { // a macro name: START_PRINT …
        while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++;
        break;
      }
      first = false;
      if (c === 79) { // O word: a subprogram
        let j = i + 1;
        while (j < n && bytes[j] !== 10 && bytes[j] !== 13) j++;
        if (/\b(sub|call|while|if|repeat)\b/i.test(String.fromCharCode(...bytes.subarray(i, Math.min(j, i + 80))))) s.skipped.subprograms++;
        i = j;
        break;
      }
      // The number after the letter.
      let j = i + 1, neg = false, v = 0, digits = 0;
      while (bytes[j] === 32 || bytes[j] === 9) j++;
      if (bytes[j] === 45) { neg = true; j++; } else if (bytes[j] === 43) j++;
      while (bytes[j] >= 48 && bytes[j] <= 57) { v = v * 10 + bytes[j] - 48; j++; digits++; }
      if (bytes[j] === 46) { j++; let f = 0.1; while (bytes[j] >= 48 && bytes[j] <= 57) { v += (bytes[j] - 48) * f; f /= 10; j++; digits++; } }
      if (!digits) { if (bytes[j] === 35 || bytes[j] === 91) bad = true; if (c === 71 || c === 77) continue; has[c - 65] = c >= 88 && c <= 90 ? 2 : 0; i = j - 1; continue; }
      if (neg) v = -v;
      if (!(v > -1e9 && v < 1e9)) { bad = true; i = j - 1; continue; } // no machine is a million metres long
      if (c === 71) gs.push(Math.round(v * 10) / 10); else if (c === 77) {
        ms.push(v);
        if (TEXT_M.has(v)) { while (j < n && bytes[j] !== 10 && bytes[j] !== 13) j++; i = j - 1; continue; }
      } else { W[c - 65] = v; has[c - 65] = 1; }
      i = j - 1;
    }
    if (bad) s.skipped.variables++;
    // Bare axis letters ("G28 X Y") count as named with no value.
    else { for (let k = 23; k < 26; k++) if (has[k] === 2) { has[k] = 1; W[k] = 0; } if (gs.length || ms.length || anyWord(has)) run(); }
    if (bytes[i] === 13 && bytes[i + 1] === 10) i++;
    i++;
    if (onProgress && (line & 65535) === 0) onProgress(i / n);
  }
  s.lines = line;
  s.time = time;
  const count = kinds.n;
  if (!count) return { positions: new Float32Array(0), kinds: new Uint8Array(0), lines: new Uint32Array(0), offsets: new Uint32Array(0), times: new Float32Array(0), layers: [], stats: s, print: false, truncated };
  const print = extruding > 0;
  if (print) {
    // Homing and priming moves came before anything showed that this is a print:
    // they are travel, and no part of its size.
    for (let k = 0; k < firstBead; k++) if (kinds.a[k] !== KIND.rapid) { kinds.a[k] = KIND.rapid; const o = k * 6, d = Math.hypot(pos.a[o + 3] - pos.a[o], pos.a[o + 4] - pos.a[o + 1], pos.a[o + 5] - pos.a[o + 2]); s.cut -= d; s.rapid += d; }
    s.min = [Infinity, Infinity, Infinity]; s.max = [-Infinity, -Infinity, -Infinity];
    const part = kinds.a.subarray(0, count).some((k) => k >= KIND.outer && k !== KIND.aside);
    for (let k = 0; k < count; k++) if (kinds.a[k] !== KIND.rapid && !(part && kinds.a[k] === KIND.aside)) for (let q = 0; q < 6; q++) { const v = pos.a[k * 6 + q], a = q % 3; if (v < s.min[a]) s.min[a] = v; if (v > s.max[a]) s.max[a] = v; }
    if (s.min[2] > 0 && s.min[2] < 1) s.min[2] = 0; // the first bead reaches down to the bed
  }
  if (s.min[0] > s.max[0]) { // only rapids
    s.min = [Infinity, Infinity, Infinity]; s.max = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < pos.n; k++) { const a = k % 3; s.min[a] = Math.min(s.min[a], pos.a[k]); s.max[a] = Math.max(s.max[a], pos.a[k]); }
  }
  const positions = pos.done(), K = kinds.done(), layers = findLayers(positions, K, print, layerMarks);
  s.bead = print ? beadWidth(s.filament, s.cut, layers) : 0;
  return { positions, kinds: K, lines: lines.done(), offsets: offs.done(), times: times.done(), layers, stats: s, print, truncated };
}
// How wide a printed line is, in mm: the plastic that went in, spread over the
// length of the path at the usual layer height.
export function beadWidth(filament, length, layers) {
  const steps = [];
  for (let i = 1; i < layers.length; i++) { const d = layers[i].z - layers[i - 1].z; if (d > 0.01) steps.push(d); }
  steps.sort((a, b) => a - b);
  const w = (filament * Math.PI * 0.875 ** 2) / (length * steps[steps.length >> 1]);
  return w > 0.15 && w < 2 ? w : 0.45; // other filament than 1.75 mm, or no layers
}
function anyWord(has) { for (let i = 0; i < 26; i++) if (has[i]) return true; return false; }

function duration(t) {
  let s = 0;
  for (const [, v, u] of t.matchAll(/(\d+)\s*([dhms])/g)) s += Number(v) * { d: 86400, h: 3600, m: 60, s: 1 }[u];
  return s;
}

// Layers of a print, or passes of a mill: runs of work at one height.
// -> [{ start, z }], start = first segment. Empty when the path has none to
// speak of (a spiral vase, a 3D surface).
export function findLayers(positions, kinds, print, marks = []) {
  const n = kinds.length;
  const work = (i) => (print ? kinds[i] >= KIND.outer : kinds[i] === KIND.cut);
  const out = [];
  if (marks.length > 1) {
    for (let m = 0; m < marks.length; m++) {
      const a = m ? marks[m] : 0, b = m + 1 < marks.length ? marks[m + 1] : n;
      let z = null;
      for (let i = marks[m]; i < b && z === null; i++) if (work(i)) z = positions[i * 6 + 5];
      if (z !== null) out.push({ start: a, z });
    }
    if (out.length > 1) return out;
    out.length = 0;
  }
  let z = null, idle = 0, flat = 0, used = 0;
  for (let i = 0; i < n; i++) {
    if (!work(i)) continue;
    used++;
    const a = positions[i * 6 + 2], b = positions[i * 6 + 5];
    if (Math.abs(a - b) < 1e-4) {
      flat++;
      if (z === null || Math.abs(b - z) > 1e-3) { out.push({ start: out.length ? idle : 0, z: b }); z = b; }
    }
    idle = i + 1;
  }
  return out.length > 1 && flat > used * 0.3 && out.length < flat / 2 + 2 ? out : [];
}
