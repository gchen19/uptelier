// Geometry shared by the Gerber and Excellon parsers. Pure: no DOM, so it runs
// in the parsing worker and in the unit tests.
//
// A parsed layer is a few flat typed arrays, not a tree of objects: a dense
// board has a few hundred thousand pads and tracks, and arrays move from the
// worker to the page without being copied.
//
//   ops    Float32Array   path commands in mm, y up (see OP)
//   ints   Int32Array     INTS numbers per object: where its commands are, its
//                         flags, and which strings name its net, pin and shape
//   nums   Float32Array   NUMS numbers per object: bounding box and line width
//
// Every filled outline is wound counter-clockwise and every hole in it
// clockwise, so filling many of them as ONE non-zero path is their union: an
// overlap stays filled, and a pad's hole does not cut through a track below it
// (which is also what the Gerber spec asks for).

export const OP = { MOVE: 0, LINE: 1, ARC: 2, CLOSE: 3, CIRCLE: 4 };
// MOVE x y | LINE x y | ARC cx cy r a0 a1 (a1 > a0: counter-clockwise) | CLOSE | CIRCLE cx cy r
export const OP_LEN = [3, 3, 6, 1, 4];

export const INTS = 7;
export const I = { START: 0, END: 1, FLAGS: 2, NET: 3, REF: 4, AP: 5, FN: 6 };
export const NUMS = 5;
export const F = { DARK: 1, STROKE: 2, FLASH: 4, REGION: 8 };

// Beyond this a phone runs out of memory before it draws anything.
export const MAX_OPS = 16e6;
export const MAX_OBJECTS = 1.5e6;
// The same for all layers of a board together, block definitions included: a
// few lines of step-and-repeat in each of 80 files would add up otherwise.
export const boardPool = () => ({ ops: 48e6, objects: 4.5e6, cutMs: 6000 });

export class TooComplex extends Error {
  constructor() { super('Too complex to draw completely'); this.name = 'TooComplex'; }
}

const TAU = Math.PI * 2;

export class LayerBuilder {
  constructor(limits = {}) {
    this.maxOps = limits.maxOps || MAX_OPS;
    this.maxObjects = limits.maxObjects || MAX_OBJECTS;
    this.pool = limits.pool || boardPool();
    this.ops = new Float32Array(4096);
    this.n = 0;
    this.ints = new Int32Array(INTS * 256);
    this.nums = new Float32Array(NUMS * 256);
    this.count = 0;
    this.strings = [''];
    this.index = new Map([['', 0]]);
  }
  str(s) {
    if (!s) return 0;
    let i = this.index.get(s);
    if (i === undefined) { i = this.strings.length; this.strings.push(s); this.index.set(s, i); }
    return i;
  }
  _room(k) {
    if (this.n + k <= this.ops.length) return;
    if (this.n + k > this.maxOps) throw new TooComplex();
    const next = new Float32Array(Math.min(this.maxOps, Math.max(this.ops.length * 2, this.n + k)));
    next.set(this.ops.subarray(0, this.n));
    this.ops = next;
  }
  // Add one object. `list` is a plain array of commands around (dx, dy).
  add(list, box, { dx = 0, dy = 0, flags = F.DARK, width = 0, net = 0, ref = 0, ap = 0, fn = 0 } = {}) {
    if (this.count >= this.maxObjects || this.pool.objects <= 0 || this.pool.ops < list.length) throw new TooComplex();
    this.pool.objects--; this.pool.ops -= list.length;
    this._room(list.length);
    const o = this.ops;
    const start = this.n;
    let n = start;
    for (let i = 0; i < list.length;) {
      const op = list[i], len = OP_LEN[op];
      o[n] = op;
      if (len > 1) { o[n + 1] = list[i + 1] + dx; o[n + 2] = list[i + 2] + dy; }
      for (let k = 3; k < len; k++) o[n + k] = list[i + k];
      n += len; i += len;
    }
    this.n = n;
    const c = this.count++;
    if ((c + 1) * INTS > this.ints.length) {
      const a = new Int32Array(this.ints.length * 2); a.set(this.ints); this.ints = a;
      const b = new Float32Array(this.nums.length * 2); b.set(this.nums); this.nums = b;
    }
    const p = c * INTS, q = c * NUMS, h = width / 2;
    this.ints[p] = start; this.ints[p + 1] = n; this.ints[p + 2] = flags;
    this.ints[p + 3] = net; this.ints[p + 4] = ref; this.ints[p + 5] = ap; this.ints[p + 6] = fn;
    this.nums[q] = box[0] + dx - h; this.nums[q + 1] = box[1] + dy - h;
    this.nums[q + 2] = box[2] + dx + h; this.nums[q + 3] = box[3] + dy + h;
    this.nums[q + 4] = width;
  }
  // Copy objects [from, to) of `src` through a transform, for step-and-repeat
  // and block apertures.
  copy(src, from, to, t, { invert = false, net = 0, ref = 0 } = {}) {
    const own = src === this;
    for (let k = from; k < to; k++) {
      const p = k * INTS;
      const list = transformOps(src.ops.subarray(src.ints[p], src.ints[p + 1]), t);
      const s = (i) => (own ? src.ints[p + i] : this.str(src.strings[src.ints[p + i]]));
      const f = src.ints[p + I.FLAGS];
      this.add(list, opsBox(list), {
        flags: invert ? f ^ F.DARK : f, width: src.nums[k * NUMS + 4] * (t.s || 1),
        net: net || s(I.NET), ref: ref || s(I.REF), ap: s(I.AP), fn: s(I.FN),
      });
    }
  }
  finish() {
    return {
      ops: this.ops.slice(0, this.n), ints: this.ints.slice(0, this.count * INTS),
      nums: this.nums.slice(0, this.count * NUMS), count: this.count, strings: this.strings,
      bounds: darkBounds(this.ints, this.nums, this.count),
    };
  }
}

function darkBounds(ints, nums, count) {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (let k = 0; k < count; k++) {
    if (!(ints[k * INTS + I.FLAGS] & F.DARK)) continue;
    const q = k * NUMS;
    if (nums[q] < a) a = nums[q];
    if (nums[q + 1] < b) b = nums[q + 1];
    if (nums[q + 2] > c) c = nums[q + 2];
    if (nums[q + 3] > d) d = nums[q + 3];
  }
  return a <= c && b <= d ? [a, b, c, d] : null;
}

export function unionBox(a, b) {
  if (!a) return b;
  if (!b) return a;
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

// t: { dx, dy, rot (degrees), s (scale), mx, my (mirror) }, applied in the
// order the spec gives: mirror, scale, rotate, then move.
export function transformOps(ops, t) {
  const rot = ((t.rot || 0) * Math.PI) / 180, s = t.s || 1;
  const mx = t.mx ? -1 : 1, my = t.my ? -1 : 1, flip = mx * my < 0;
  const cos = Math.cos(rot), sin = Math.sin(rot), dx = t.dx || 0, dy = t.dy || 0;
  const out = [];
  const pt = (x, y) => { const X = x * s * mx, Y = y * s * my; out.push(X * cos - Y * sin + dx, X * sin + Y * cos + dy); };
  const ang = (a) => { let v = a; if (t.mx) v = Math.PI - v; if (t.my) v = -v; return v + rot; };
  for (let i = 0; i < ops.length; i += OP_LEN[ops[i]]) {
    const op = ops[i];
    out.push(op);
    if (op === OP.CLOSE) continue;
    pt(ops[i + 1], ops[i + 2]);
    if (op === OP.ARC) {
      const a0 = ang(ops[i + 4]);
      out.push(ops[i + 3] * s, a0, a0 + (ops[i + 5] - ops[i + 4]) * (flip ? -1 : 1));
    } else if (op === OP.CIRCLE) out.push(ops[i + 3] * s);
  }
  // A mirror turns outlines into holes and back; undo it for filled shapes.
  return flip ? reverseFills(out) : out;
}

// Reverse the direction of every closed subpath (open ones, i.e. strokes, and
// whole circles have no direction that matters).
function reverseFills(ops) {
  const out = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i] !== OP.MOVE) { const len = OP_LEN[ops[i]]; for (let k = 0; k < len; k++) out.push(ops[i + k]); i += len; continue; }
    let j = i;
    const sub = [];
    do { sub.push(j); j += OP_LEN[ops[j]]; } while (j < ops.length && ops[j] !== OP.MOVE && ops[j] !== OP.CIRCLE);
    const closed = ops[sub[sub.length - 1]] === OP.CLOSE;
    if (!closed) { for (let k = i; k < j; k++) out.push(ops[k]); i = j; continue; }
    out.push(...reversePath(ops, i, j));
    i = j;
  }
  return out;
}

function endOf(ops, i) {
  if (ops[i] === OP.ARC) return [ops[i + 1] + ops[i + 3] * Math.cos(ops[i + 5]), ops[i + 2] + ops[i + 3] * Math.sin(ops[i + 5])];
  return [ops[i + 1], ops[i + 2]];
}

// One closed subpath [from, to), MOVE … CLOSE, the other way round.
export function reversePath(ops, from = 0, to = ops.length) {
  const at = [];
  for (let i = from; i < to; i += OP_LEN[ops[i]]) if (ops[i] !== OP.CLOSE) at.push(i);
  const [ex, ey] = endOf(ops, at[at.length - 1]);
  const out = [OP.MOVE, ex, ey];
  for (let k = at.length - 1; k > 0; k--) {
    const i = at[k];
    if (ops[i] === OP.ARC) out.push(OP.ARC, ops[i + 1], ops[i + 2], ops[i + 3], ops[i + 5], ops[i + 4]);
    else { const [x, y] = endOf(ops, at[k - 1]); out.push(OP.LINE, x, y); }
  }
  out.push(OP.CLOSE);
  return out;
}

export function segmentsFor(r, sweep, tol = 0.005) {
  if (!(r > 0)) return 1;
  const step = 2 * Math.acos(Math.max(0.5, 1 - tol / r));
  return Math.max(1, Math.min(180, Math.ceil(Math.abs(sweep) / Math.max(step, 0.035))));
}

// Flatten commands into polylines: [{ pts: [x, y, …], closed }].
export function flatten(ops, tol = 0.005, from = 0, to = ops.length) {
  const out = [];
  let cur = null;
  for (let i = from; i < to; i += OP_LEN[ops[i]]) {
    const op = ops[i];
    if (op === OP.MOVE) { cur = { pts: [ops[i + 1], ops[i + 2]], closed: false }; out.push(cur); }
    else if (op === OP.LINE) cur.pts.push(ops[i + 1], ops[i + 2]);
    else if (op === OP.ARC) {
      const r = ops[i + 3], a0 = ops[i + 4], sw = ops[i + 5] - a0, n = segmentsFor(r, sw, tol);
      for (let k = 1; k <= n; k++) { const a = a0 + (sw * k) / n; cur.pts.push(ops[i + 1] + r * Math.cos(a), ops[i + 2] + r * Math.sin(a)); }
    } else if (op === OP.CLOSE) { if (cur) cur.closed = true; } else {
      const r = ops[i + 3], n = Math.max(12, segmentsFor(r, TAU, tol)), pts = [];
      for (let k = 0; k < n; k++) { const a = (TAU * k) / n; pts.push(ops[i + 1] + r * Math.cos(a), ops[i + 2] + r * Math.sin(a)); }
      out.push({ pts, closed: true });
    }
  }
  return out;
}

export function area(pts) {
  let s = 0;
  for (let i = 0, j = pts.length - 2; i < pts.length; j = i, i += 2) s += pts[j] * pts[i + 1] - pts[i] * pts[j + 1];
  return s / 2;
}

// Make a closed MOVE … CLOSE path counter-clockwise (or clockwise, for a hole).
export function wind(path, ccw = true) {
  const a = area(flatten(path, 0.05)[0].pts);
  return (a >= 0) === ccw ? path : reversePath(path);
}

// Exact box of commands: arcs reach past their end points at 0, 90, 180, 270°.
export function opsBox(ops) {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  const p = (x, y) => { if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y; };
  for (let i = 0; i < ops.length; i += OP_LEN[ops[i]]) {
    const op = ops[i];
    if (op === OP.CLOSE) continue;
    const x = ops[i + 1], y = ops[i + 2], r = ops[i + 3];
    if (op === OP.CIRCLE) { p(x - r, y - r); p(x + r, y + r); } else if (op === OP.ARC) {
      const lo = Math.min(ops[i + 4], ops[i + 5]), hi = Math.max(ops[i + 4], ops[i + 5]);
      p(x + r * Math.cos(lo), y + r * Math.sin(lo)); p(x + r * Math.cos(hi), y + r * Math.sin(hi));
      for (let q = Math.ceil(lo / (Math.PI / 2)); q * (Math.PI / 2) < hi; q++) p(x + r * Math.cos((q * Math.PI) / 2), y + r * Math.sin((q * Math.PI) / 2));
    } else p(x, y);
  }
  return [a, b, c, d];
}

export function polyPath(pts) {
  const out = [OP.MOVE, pts[0], pts[1]];
  for (let i = 2; i < pts.length; i += 2) out.push(OP.LINE, pts[i], pts[i + 1]);
  out.push(OP.CLOSE);
  return out;
}

export function ringPath(cx, cy, ro, ri) {
  const out = [OP.CIRCLE, cx, cy, ro];
  if (ri > 0) out.push(OP.MOVE, cx + ri, cy, OP.ARC, cx, cy, ri, TAU, 0, OP.CLOSE);
  return out;
}

// Convex hull (monotone chain), counter-clockwise, of [x, y, …].
export function hull(pts) {
  const p = [];
  for (let i = 0; i < pts.length; i += 2) p.push([pts[i], pts[i + 1]]);
  p.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (it) => {
    const h = [];
    for (const q of it) { while (h.length > 1 && cross(h[h.length - 2], h[h.length - 1], q) <= 0) h.pop(); h.push(q); }
    h.pop();
    return h;
  };
  return [...half(p), ...half([...p].reverse())].flat();
}

// Is (x, y) inside the filled commands? Non-zero winding over flattened paths.
function insideFill(ops, from, to, x, y) {
  let w = 0;
  for (const { pts } of flatten(ops, 0.02, from, to)) {
    for (let i = 0, j = pts.length - 2; i < pts.length; j = i, i += 2) {
      const y0 = pts[j + 1], y1 = pts[i + 1];
      if ((y0 <= y) === (y1 <= y)) continue;
      const side = (pts[i] - pts[j]) * (y - y0) - (x - pts[j]) * (y1 - y0);
      if (y1 > y0 && side > 0) w++; else if (y1 < y0 && side < 0) w--;
    }
  }
  return w !== 0;
}
function nearStroke(ops, from, to, x, y, d) {
  for (const { pts, closed } of flatten(ops, 0.02, from, to)) {
    const n = pts.length;
    if (n === 2 && Math.hypot(pts[0] - x, pts[1] - y) <= d) return true;
    for (let i = 2; i < n + (closed ? 2 : 0); i += 2) {
      const ax = pts[i - 2], ay = pts[i - 1], bx = pts[i % n] - ax, by = pts[(i + 1) % n] - ay;
      const L = bx * bx + by * by;
      const t = L ? Math.max(0, Math.min(1, ((x - ax) * bx + (y - ay) * by) / L)) : 0;
      if (Math.hypot(ax + t * bx - x, ay + t * by - y) <= d) return true;
    }
  }
  return false;
}

// The object of a layer at (x, y), within `slop` mm, preferring the smallest
// one: a via inside a copper pour is the via. Returns its index or -1.
export function hitTest(layer, x, y, slop = 0) {
  const { ops, ints, nums, count } = layer;
  let best = -1, bestA = Infinity;
  for (let k = 0; k < count; k++) {
    const q = k * NUMS;
    if (x < nums[q] - slop || x > nums[q + 2] + slop || y < nums[q + 1] - slop || y > nums[q + 3] + slop) continue;
    const p = k * INTS, f = ints[p + I.FLAGS];
    // Pads win over tracks, tracks over pours, whatever their boxes say.
    const rank = f & F.FLASH ? 0 : f & F.STROKE ? 1 : 2;
    const a = rank * 1e6 + (nums[q + 2] - nums[q]) * (nums[q + 3] - nums[q + 1]);
    const dark = f & F.DARK;
    if (dark ? a >= bestA : best < 0) continue;
    const on = f & F.STROKE
      ? nearStroke(ops, ints[p], ints[p + 1], x, y, nums[q + 4] / 2 + slop)
      : insideFill(ops, ints[p], ints[p + 1], x, y) || (dark && f & F.FLASH && slop > 0 && nearStroke(ops, ints[p], ints[p + 1], x, y, slop));
    if (!on) continue;
    // A clear object erases what came before it, down to the board.
    if (dark) { best = k; bestA = a; } else { best = -1; bestA = Infinity; }
  }
  return best;
}

// Closed loops traced by a layer's lines and filled outlines: the board edge.
// CAD tools write the edge as loose segments in any order and direction, with
// ends that miss each other by a rounding step, so they are chained end to end.
export function outlineLoops(layer) {
  const { ops, ints, nums, count, bounds } = layer;
  if (!bounds) return [];
  const loops = [], open = [];
  let total = 0;
  for (let k = 0; k < count && total < 2e5; k++) {
    const p = k * INTS, f = ints[p + I.FLAGS];
    if (!(f & F.DARK) || f & F.FLASH) continue;
    for (const { pts, closed } of flatten(ops, 0.01, ints[p], ints[p + 1])) {
      if (pts.length < 4) continue;
      total += pts.length;
      const n = pts.length;
      if (closed || (n > 6 && Math.hypot(pts[0] - pts[n - 2], pts[1] - pts[n - 1]) < 0.005)) loops.push(pts); else open.push(pts);
    }
  }
  const diag = Math.hypot(bounds[2] - bounds[0], bounds[3] - bounds[1]);
  const maxW = nums.length ? nums[4] : 0;
  let rest = open;
  for (const tol of [0.002, 0.02, Math.min(0.2, Math.max(maxW, 0.05)), Math.min(1, diag * 0.005)]) {
    if (!rest.length || rest.length > 20000) break;
    rest = chain(rest, tol, loops);
  }
  const big = (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]);
  const out = [];
  for (const pts of loops) {
    const a = Math.abs(area(pts));
    if (a < big * 1e-4) continue;
    // An edge drawn twice would cancel itself out under the even-odd rule.
    const b = opsBox(polyPath(pts));
    if (out.some((o) => Math.abs(o.area - a) < a * 0.005 && o.box.every((v, i) => Math.abs(v - b[i]) < 0.05))) continue;
    out.push({ pts, area: a, box: b });
  }
  return out.sort((x, y) => y.area - x.area);
}

function chain(segs, tol, loops) {
  const cell = Math.max(tol, 1e-4) * 2;
  const grid = new Map();
  const key = (x, y) => `${Math.round(x / cell)},${Math.round(y / cell)}`;
  const put = (i, x, y) => { const k = key(x, y); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); };
  segs.forEach((s, i) => { put(i, s[0], s[1]); put(i, s[s.length - 2], s[s.length - 1]); });
  const used = new Uint8Array(segs.length);
  const find = (x, y) => {
    let best = -1, bd = tol, rev = false;
    const gx = Math.round(x / cell), gy = Math.round(y / cell);
    for (let i = gx - 1; i <= gx + 1; i++) for (let j = gy - 1; j <= gy + 1; j++) {
      for (const n of grid.get(`${i},${j}`) || []) {
        if (used[n]) continue;
        const s = segs[n], d0 = Math.hypot(s[0] - x, s[1] - y), d1 = Math.hypot(s[s.length - 2] - x, s[s.length - 1] - y);
        if (d0 <= bd) { best = n; bd = d0; rev = false; }
        if (d1 < bd) { best = n; bd = d1; rev = true; }
      }
    }
    return best < 0 ? null : { n: best, rev };
  };
  const rest = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    let path = segs[i].slice();
    let closed = false;
    for (let pass = 0; pass < 2 && !closed; pass++) {
      for (;;) {
        const x = path[path.length - 2], y = path[path.length - 1];
        if (path.length > 6 && Math.hypot(path[0] - x, path[1] - y) <= tol) { closed = true; break; }
        const hit = find(x, y);
        if (!hit) break;
        used[hit.n] = 1;
        const s = hit.rev ? flipPts(segs[hit.n]) : segs[hit.n];
        for (let k = 2; k < s.length; k++) path.push(s[k]);
      }
      if (!closed) path = flipPts(path); // now grow from the other end
    }
    if (closed) loops.push(path); else rest.push(path);
  }
  return rest;
}
function flipPts(p) {
  const out = [];
  for (let i = p.length - 2; i >= 0; i -= 2) out.push(p[i], p[i + 1]);
  return out;
}
