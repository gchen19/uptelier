// Draws a layout into pixels, the way mask-layout tools do: every layer has its
// own one-bit planes, shapes only set bits, and the planes are combined with
// colours and fill patterns at the end. Setting bits costs the same however
// many shapes overlap, two shapes of one layer merge as they do on the wafer,
// and nothing depends on what the browser's canvas is good at.
//
// Cells stay cells: one that is a few pixels wide becomes a dot per layer
// without looking inside, one that is off screen is skipped, and a dense array
// is stepped through a pixel at a time. So the cost follows the screen, not the
// number of transistors.

// 16x16 patterns, each row repeated to fill a 32-bit word.
const P = [
  () => true,
  (x, y) => (x + y) % 8 === 0,
  (x, y) => (x - y + 64) % 8 === 0,
  (x, y) => x % 4 === 0 && y % 4 === 0,
  (x, y) => y % 8 === 4,
  (x, y) => x % 8 === 0,
  (x, y) => (x + y) % 8 === 0 || (x - y + 64) % 8 === 0,
  (x, y) => (x % 8 === 0 && y % 8 === 0) || (x % 8 === 4 && y % 8 === 4),
  (x, y) => (x + y) % 16 < 3,
];
export const PATTERNS = P.map((f) => {
  const rows = new Uint32Array(16);
  for (let y = 0; y < 16; y++) { let v = 0; for (let x = 0; x < 16; x++) if (f(x, y)) v |= 1 << x; rows[y] = (v | (v << 16)) >>> 0; }
  return rows;
});

// pattern: a number, or rows of bits that a .lyp brought along. -> rows, or null
export const bitsOf = (p) => (typeof p === 'object' ? p : p >= 0 ? PATTERNS[p] : null);

const SMALL = 3; // px: below this a cell is a dot and a shape has no outline

export class Raster {
  constructor(w, h) {
    this.w = w; this.h = h;
    this.wpl = (w + 31) >> 5;
    this.planes = new Map(); // layer -> { fill, edge, tint }
  }
  of(li) {
    let p = this.planes.get(li);
    if (!p) { const n = this.wpl * this.h; p = { fill: new Uint32Array(n), edge: new Uint32Array(n), tint: new Uint32Array(n) }; this.planes.set(li, p); }
    return p;
  }
  // Pixels x0..x1, y0..y1 inclusive.
  box(b, x0, y0, x1, y1) {
    if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0; if (x1 >= this.w) x1 = this.w - 1; if (y1 >= this.h) y1 = this.h - 1;
    if (x0 > x1 || y0 > y1) return;
    const a = x0 >> 5, z = x1 >> 5, ma = -1 << (x0 & 31), mz = -1 >>> (31 - (x1 & 31));
    for (let r = y0 * this.wpl, e = y1 * this.wpl; r <= e; r += this.wpl) {
      if (a === z) b[r + a] |= ma & mz;
      else { b[r + a] |= ma; for (let i = a + 1; i < z; i++) b[r + i] = 0xffffffff; b[r + z] |= mz; }
    }
  }
  frame(b, x0, y0, x1, y1) { this.box(b, x0, y0, x1, y0); this.box(b, x0, y1, x1, y1); this.box(b, x0, y0, x0, y1); this.box(b, x1, y0, x1, y1); }
  line(b, x0, y0, x1, y1) {
    // Clip first (Liang-Barsky): zoomed far in, a line can be millions of pixels long.
    const W = this.w - 1, H = this.h - 1, dx = x1 - x0, dy = y1 - y0;
    let t0 = 0, t1 = 1;
    for (const [p, q] of [[-dx, x0], [dx, W - x0], [-dy, y0], [dy, H - y0]]) {
      if (p === 0) { if (q < 0) return; } else { const r = q / p; if (p < 0) { if (r > t1) return; if (r > t0) t0 = r; } else { if (r < t0) return; if (r < t1) t1 = r; } }
    }
    let x = Math.round(x0 + t0 * dx), y = Math.round(y0 + t0 * dy);
    const ex = Math.round(x0 + t1 * dx), ey = Math.round(y0 + t1 * dy);
    if (y === ey || x === ex) { this.box(b, Math.min(x, ex), Math.min(y, ey), Math.max(x, ex), Math.max(y, ey)); return; }
    const ax = Math.abs(ex - x), ay = -Math.abs(ey - y), sx = x < ex ? 1 : -1, sy = y < ey ? 1 : -1;
    let err = ax + ay;
    for (;;) {
      if (x >= 0 && y >= 0 && x <= W && y <= H) b[y * this.wpl + (x >> 5)] |= 1 << (x & 31);
      if (x === ex && y === ey) return;
      const e2 = 2 * err;
      if (e2 >= ay) { err += ay; x += sx; }
      if (e2 <= ax) { err += ax; y += sy; }
    }
  }
  // Filled polygon, nonzero winding (a path that crosses itself stays solid).
  // q: pixel coordinates x,y …, n numbers.
  poly(p, q, n) {
    const H = this.h;
    let e = this.edges || (this.edges = new Float64Array(4096));
    if (e.length < n * 2) e = this.edges = new Float64Array(n * 4);
    // Edge records: y of the first row, y of the last, x there, slope (sign = direction).
    const list = [];
    let k = 0;
    for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
      let x0 = q[j], y0 = q[j + 1], x1 = q[i], y1 = q[i + 1];
      this.line(p.edge, x0, y0, x1, y1);
      let dir = 1;
      if (y0 === y1) continue;
      if (y0 > y1) { let t = x0; x0 = x1; x1 = t; t = y0; y0 = y1; y1 = t; dir = -1; }
      const from = Math.max(0, Math.ceil(y0 - 0.5)), to = Math.min(H - 1, Math.ceil(y1 - 0.5) - 1);
      if (from > to) continue;
      const m = (x1 - x0) / (y1 - y0);
      list.push({ from, to, x: x0 + (from + 0.5 - y0) * m, m, dir });
      k++;
    }
    if (!k) return;
    list.sort((a, b) => a.from - b.from);
    const act = [];
    let next = 0;
    for (let y = list[0].from; next < k || act.length; y++) {
      if (!act.length && next < k && list[next].from > y) y = list[next].from;
      while (next < k && list[next].from === y) act.push(list[next++]);
      for (let i = 1; i < act.length; i++) { const a = act[i]; let j = i - 1; while (j >= 0 && act[j].x > a.x) { act[j + 1] = act[j]; j--; } act[j + 1] = a; }
      let wind = 0;
      for (let i = 0; i < act.length; i++) {
        const a = act[i], before = wind;
        wind += a.dir;
        if (before === 0) this.sx = a.x;
        else if (wind === 0) { const l = Math.ceil(this.sx - 0.5), r = Math.ceil(a.x - 0.5) - 1; if (r >= l) this.box(p.fill, l, y, r, y); }
      }
      let o = 0;
      for (let i = 0; i < act.length; i++) if (act[i].to > y) { act[i].x += act[i].m; act[o++] = act[i]; }
      act.length = o;
    }
  }
  // Paint the planes over bg, the bottom one first.
  // layers: [{ li, color: [r,g,b], frame: the same for its outlines, if another, pattern }]
  // ox, oy: where the world's origin is, so patterns stick to the shapes.
  compose(layers, bg, ox = 0, oy = 0) {
    const { w, h, wpl } = this, out = new Uint8ClampedArray(w * h * 4), px = new Uint32Array(out.buffer);
    px.fill((255 << 24) | (bg[2] << 16) | (bg[1] << 8) | bg[0]);
    const mod = (v, n) => ((Math.round(v) % n) + n) % n;
    const sx = mod(ox, 32);
    for (const L of layers) {
      const p = this.planes.get(L.li);
      if (!p) continue;
      const pat = bitsOf(L.pattern), high = pat ? pat.length : 1, sy = mod(oy, high);
      const [r0, g0, b0] = L.color, [r1, g1, b1] = L.frame || L.color;
      // Weights out of 256 for the three ways a pixel can be covered.
      const tintA = 120, patA = L.pattern === 0 ? 150 : 135, softA = typeof L.pattern === 'object' ? 0 : pat ? 44 : 14, edgeA = pat ? 225 : 170;
      for (let y = 0; y < h; y++) {
        let row = pat ? pat[(y - sy + high) % high] : 0;
        if (sx && pat) row = ((row << sx) | (row >>> (32 - sx))) >>> 0;
        for (let i = 0, at = y * wpl; i < wpl; i++, at++) {
          const E = p.edge[at], T = p.tint[at], F = p.fill[at];
          let any = E | T | F;
          while (any) {
            const bit = 31 - Math.clz32(any & -any);
            any &= any - 1;
            const x = (i << 5) + bit;
            if (x >= w) break;
            const m = 1 << bit, e = E & m, r = e ? r1 : r0, g = e ? g1 : g0, b = e ? b1 : b0;
            const a = e ? edgeA : T & m ? tintA : row & m ? patA : softA;
            const q = y * w + x, c = px[q], R = c & 255, G = (c >> 8) & 255, B = (c >> 16) & 255;
            px[q] = 0xff000000 | ((B + (((b - B) * a) >> 8)) << 16) | ((G + (((g - G) * a) >> 8)) << 8) | (R + (((r - R) * a) >> 8));
          }
        }
      }
    }
    return out;
  }
}

// One picture of one cell. step(ms) works for about that long; done says when
// it is finished, so a worker can look at its messages in between.
export class Render {
  // view: { scale (px per dbu), tx, ty } so that px = x*scale + tx, py = ty - y*scale
  constructor(lay, root, visible, view, w, h) {
    this.lay = lay;
    this.vis = visible; // Uint8Array per layer
    this.r = new Raster(w, h);
    this.w = w; this.h = h;
    this.boxes = visibleBoxes(lay, visible);
    this.stack = [];
    this.spin = 0;
    this.q = new Float64Array(256);
    this.shapes = 0;
    if (this.boxes[root]) this.enter(root, view.scale, 0, 0, -view.scale, view.tx, view.ty);
    this.done = !this.stack.length;
  }
  // a..f: cell -> pixels, X = a x + c y + e, Y = b x + d y + f
  enter(ci, a, b, c, d, e, f) { if (Number.isFinite(a + b + c + d + e + f)) this.stack.push({ c: this.lay.cells[ci], a, b, c2: c, d, e, f, li: 0, ref: 0, i: 0, j: 0, box: null, near: null }); }
  step(ms) {
    const until = performance.now() + ms;
    let tick = 0;
    while (this.stack.length) {
      if ((++tick & 255) === 0 && performance.now() > until) return false;
      const t = this.stack[this.stack.length - 1];
      if (t.li < t.c.layers.length) {
        const l = t.c.layers[t.li++];
        if (this.vis[l.li]) { this.layer(t, l); if (l.count > 2000 && performance.now() > until) return false; }
        continue;
      }
      if (!this.nextRef(t)) this.stack.pop();
    }
    this.done = true;
    return true;
  }
  layer(t, l) {
    const { a, b, c2: c, d, e, f, } = t, { w, h, r } = this, p = r.of(l.li);
    // Which part of the cell is on screen, to skip shapes in cell coordinates.
    const ortho = (b === 0 && c === 0) || (a === 0 && d === 0);
    const R = l.rects, small = SMALL;
    if (ortho) {
      const [vx0, vy0, vx1, vy1] = invBox(a, b, c, d, e, f, w, h);
      const straight = b === 0;
      for (let i = 0; i < R.length; i += 4) {
        if (R[i + 2] < vx0 || R[i] > vx1 || R[i + 3] < vy0 || R[i + 1] > vy1) continue;
        let x0, y0, x1, y1;
        if (straight) { x0 = a * R[i] + e; x1 = a * R[i + 2] + e; y0 = d * R[i + 1] + f; y1 = d * R[i + 3] + f; } else { x0 = c * R[i + 1] + e; x1 = c * R[i + 3] + e; y0 = b * R[i] + f; y1 = b * R[i + 2] + f; }
        if (x0 > x1) { const s = x0; x0 = x1; x1 = s; }
        if (y0 > y1) { const s = y0; y0 = y1; y1 = s; }
        this.shapes++;
        const X0 = Math.round(x0), Y0 = Math.round(y0), X1 = Math.max(X0, Math.round(x1) - 1), Y1 = Math.max(Y0, Math.round(y1) - 1);
        if (X1 - X0 < small && Y1 - Y0 < small) r.box(p.tint, X0, Y0, X1, Y1);
        else { r.box(p.fill, X0, Y0, X1, Y1); r.frame(p.edge, X0, Y0, X1, Y1); }
      }
    } else {
      const q = this.q;
      for (let i = 0; i < R.length; i += 4) {
        q[0] = R[i]; q[1] = R[i + 1]; q[2] = R[i + 2]; q[3] = R[i + 1]; q[4] = R[i + 2]; q[5] = R[i + 3]; q[6] = R[i]; q[7] = R[i + 3];
        this.polygon(p, q, 0, 8, a, b, c, d, e, f, null, 0);
      }
    }
    for (let i = 0, from = 0; i < l.ends.length; i++) { this.polygon(p, l.pts, from * 2, l.ends[i] * 2, a, b, c, d, e, f, l.boxes, i * 4); from = l.ends[i]; }
    for (let i = 0, from = 0; i < l.wireEnds.length; i++) {
      for (let k = from; k + 1 < l.wireEnds[i]; k++) {
        const x0 = l.wires[k * 2], y0 = l.wires[k * 2 + 1], x1 = l.wires[k * 2 + 2], y1 = l.wires[k * 2 + 3];
        r.line(p.edge, a * x0 + c * y0 + e, b * x0 + d * y0 + f, a * x1 + c * y1 + e, b * x1 + d * y1 + f);
      }
      this.shapes++;
      from = l.wireEnds[i];
    }
  }
  polygon(p, pts, from, to, a, b, c, d, e, f, boxes, at) {
    if (boxes) {
      const [x0, y0, x1, y1] = fwdBox(a, b, c, d, e, f, boxes[at], boxes[at + 1], boxes[at + 2], boxes[at + 3]);
      if (x1 < 0 || y1 < 0 || x0 > this.w || y0 > this.h) return;
      if (x1 - x0 < SMALL && y1 - y0 < SMALL) { this.shapes++; const X = Math.round(x0), Y = Math.round(y0); this.r.box(p.tint, X, Y, Math.max(X, Math.round(x1) - 1), Math.max(Y, Math.round(y1) - 1)); return; }
    }
    const n = to - from;
    let q = this.out || (this.out = new Float64Array(1024));
    if (q.length < n) q = this.out = new Float64Array(n * 2);
    for (let i = 0; i < n; i += 2) { const x = pts[from + i], y = pts[from + i + 1]; q[i] = a * x + c * y + e; q[i + 1] = b * x + d * y + f; }
    this.shapes++;
    this.r.poly(p, q, n);
  }
  // Move to the next copy of the next child; false when the cell is finished.
  // Returns true now and then without having moved, so that a long run of copies
  // off the screen can't keep step() from looking at the clock.
  nextRef(t) {
    const refs = t.c.refs, lay = this.lay;
    const past = () => { t.ref += 5; t.box = null; };
    const rb = t.c.rbox;
    if (rb && !t.near) t.near = invBox(t.a, t.b, t.c2, t.d, t.e, t.f, this.w, this.h);
    while (t.ref < refs.length) {
      if (rb && !t.box) { t.ref = nextNear(rb, t.near, t.ref); if (t.ref >= refs.length) break; }
      const k = refs[t.ref], kb = k >= 0 ? this.boxes[k] : null;
      if (!kb) { past(); continue; }
      const m = lay.xf[refs[t.ref + 3]], x = refs[t.ref + 1], y = refs[t.ref + 2], { a, b, c2: c, d, e, f } = t;
      const A = a * m[0] + c * m[1], B = b * m[0] + d * m[1], C = a * m[2] + c * m[3], D = b * m[2] + d * m[3], E = a * x + c * y + e, F = b * x + d * y + f;
      const ri = refs[t.ref + 4];
      if (!t.box) {
        t.box = fwdBox(A, B, C, D, E, F, kb[0], kb[1], kb[2], kb[3]);
        if (ri) t.rng = this.range(lay.reps[ri], t.box, a, b, c, d);
        t.i = t.rng && ri ? t.rng.i0 : 0; t.j = t.rng && ri ? t.rng.j0 : 0;
      }
      const bx = t.box;
      if (!ri) {
        past();
        if (bx[2] < 0 || bx[3] < 0 || bx[0] > this.w || bx[1] > this.h) continue;
        if (bx[2] - bx[0] <= SMALL && bx[3] - bx[1] <= SMALL) { this.dot(k, A, B, C, D, E, F); continue; }
        this.enter(k, A, B, C, D, E, F);
        return true;
      }
      const g = t.rng, rep = lay.reps[ri], tiny = bx[2] - bx[0] <= SMALL && bx[3] - bx[1] <= SMALL;
      if (rep.offs) {
        while (t.i < rep.offs.length) {
          if ((++this.spin & 4095) === 0) return true;
          const ox = rep.offs[t.i], oy = rep.offs[t.i + 1], X = a * ox + c * oy, Y = b * ox + d * oy;
          t.i += 2;
          if (bx[2] + X < 0 || bx[3] + Y < 0 || bx[0] + X > this.w || bx[1] + Y > this.h) continue;
          if (tiny) { this.dot(k, A, B, C, D, E + X, F + Y); continue; }
          this.enter(k, A, B, C, D, E + X, F + Y);
          return true;
        }
        past();
        continue;
      }
      while (t.j <= g.j1 && g.i0 <= g.i1) {
        while (t.i <= g.i1) {
          if ((++this.spin & 4095) === 0) return true;
          const X = t.i * g.ax + t.j * g.bx, Y = t.i * g.ay + t.j * g.by;
          t.i += g.si;
          if (bx[2] + X < 0 || bx[3] + Y < 0 || bx[0] + X > this.w || bx[1] + Y > this.h) continue;
          if (tiny) { this.dot(k, A, B, C, D, E + X, F + Y); continue; }
          this.enter(k, A, B, C, D, E + X, F + Y);
          return true;
        }
        t.i = g.i0; t.j += g.sj;
      }
      past();
    }
    return false;
  }
  // Which copies of a lattice can touch the screen, and the step at which two
  // neighbours land on the same pixel.
  range(rep, bx, a, b, c, d) {
    if (rep.offs) return { i0: 0, j0: 0 };
    const ax = a * rep.ax + c * rep.ay, ay = b * rep.ax + d * rep.ay, bx2 = a * rep.bx + c * rep.by, by2 = b * rep.bx + d * rep.by;
    const g = { ax, ay, bx: bx2, by: by2, i0: 0, i1: rep.nx - 1, j0: 0, j1: rep.ny - 1, si: 1, sj: 1 };
    const pa = Math.hypot(ax, ay), pb = Math.hypot(bx2, by2);
    if (pa < 1 && rep.nx > 1) g.si = pa < 1e-9 ? rep.nx : Math.min(rep.nx, Math.floor(1 / pa));
    if (pb < 1 && rep.ny > 1) g.sj = pb < 1e-9 ? rep.ny : Math.min(rep.ny, Math.floor(1 / pb));
    // The offsets (X, Y) that keep the child's box on screen.
    const x0 = -bx[2], x1 = this.w - bx[0], y0 = -bx[3], y1 = this.h - bx[1];
    const det = ax * by2 - ay * bx2;
    if (rep.nx > 1 && rep.ny > 1 && Math.abs(det) > 1e-12) {
      let i0 = Infinity, i1 = -Infinity, j0 = Infinity, j1 = -Infinity;
      for (const [X, Y] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
        const i = (X * by2 - Y * bx2) / det, j = (Y * ax - X * ay) / det;
        i0 = Math.min(i0, i); i1 = Math.max(i1, i); j0 = Math.min(j0, j); j1 = Math.max(j1, j);
      }
      g.i0 = Math.max(0, Math.floor(i0)); g.i1 = Math.min(g.i1, Math.ceil(i1)); g.j0 = Math.max(0, Math.floor(j0)); g.j1 = Math.min(g.j1, Math.ceil(j1));
    } else if (rep.nx > 1 && rep.ny === 1) { const s = span(ax, ay, x0, x1, y0, y1); g.i0 = Math.max(0, s[0]); g.i1 = Math.min(g.i1, s[1]); } else if (rep.ny > 1 && rep.nx === 1) { const s = span(bx2, by2, x0, x1, y0, y1); g.j0 = Math.max(0, s[0]); g.j1 = Math.min(g.j1, s[1]); }
    // Steps start at multiples, or panning would make a dense array shimmer.
    g.i0 -= g.i0 % g.si; g.j0 -= g.j0 % g.sj;
    return g;
  }
  // A cell too small to look into: its extent on each layer.
  dot(ci, a, b, c, d, e, f) {
    for (const s of this.lay.cells[ci].sub) {
      if (!this.vis[s.li]) continue;
      const q = fwdBox(a, b, c, d, e, f, s.box[0], s.box[1], s.box[2], s.box[3]);
      const X = Math.round(q[0]), Y = Math.round(q[1]);
      this.r.box(this.r.of(s.li).tint, X, Y, Math.max(X, Math.round(q[2]) - 1), Math.max(Y, Math.round(q[3]) - 1));
    }
    this.shapes++;
  }
}

// The first reference from i on whose box meets q.
function nextNear(rb, q, i) {
  const [x0, y0, x1, y1] = q;
  let k = i / 5 * 4;
  while (k < rb.length && (rb[k + 2] < x0 || rb[k] > x1 || rb[k + 3] < y0 || rb[k + 1] > y1)) k += 4;
  return k / 4 * 5;
}
function span(vx, vy, x0, x1, y0, y1) {
  let lo = -Infinity, hi = Infinity;
  for (const [v, p, q] of [[vx, x0, x1], [vy, y0, y1]]) {
    if (Math.abs(v) < 1e-12) { if (p > 0 || q < 0) return [0, -1]; continue; }
    const s = p / v, t = q / v;
    lo = Math.max(lo, Math.min(s, t)); hi = Math.min(hi, Math.max(s, t));
  }
  return [Number.isFinite(lo) ? Math.floor(lo) : 0, Number.isFinite(hi) ? Math.ceil(hi) : 1e9];
}
export function fwdBox(a, b, c, d, e, f, x0, y0, x1, y1) {
  const p = a * x0, q = a * x1, r = c * y0, s = c * y1, t = b * x0, u = b * x1, v = d * y0, w = d * y1;
  return [Math.min(p, q) + Math.min(r, s) + e, Math.min(t, u) + Math.min(v, w) + f, Math.max(p, q) + Math.max(r, s) + e, Math.max(t, u) + Math.max(v, w) + f];
}
// The screen in cell coordinates.
export function invBox(a, b, c, d, e, f, w, h) {
  const det = a * d - b * c || 1e-300, A = d / det, B = -b / det, C = -c / det, D = a / det;
  return fwdBox(A, B, C, D, -(A * e + C * f), -(B * e + D * f), 0, 0, w, h);
}

// Each cell's extent on the visible layers only (null = nothing to draw).
// Kept until the layers change: every picture, tap and label asks for them.
export function visibleBoxes(lay, visible) {
  const key = Array.prototype.join.call(visible, '');
  if (lay.vb && lay.vb.key === key) return lay.vb.boxes;
  const boxes = lay.cells.map((c) => {
    let b = null;
    for (const s of c.sub || []) {
      if (!visible[s.li]) continue;
      if (!b) b = s.box.slice();
      else { if (s.box[0] < b[0]) b[0] = s.box[0]; if (s.box[1] < b[1]) b[1] = s.box[1]; if (s.box[2] > b[2]) b[2] = s.box[2]; if (s.box[3] > b[3]) b[3] = s.box[3]; }
    }
    return b;
  });
  lay.vb = { key, boxes };
  return boxes;
}

// ---- questions about a place ----------------------------------------------

// Visit every copy of every cell whose box meets [x0,y0,x1,y1] (root
// coordinates). cb(cell, m [a b c d e f], path) -> false to not look inside.
export function walk(lay, root, boxes, box, cb, limit = 200000) {
  let n = 0, spin = 0, depth = 0;
  // Nobody draws a chip 300 levels deep; a broken file can be, and would
  // overrun the stack.
  const go = (...a) => { if (depth < 300) { depth++; look(...a); depth--; } };
  const look = (ci, m, path) => {
    if (n++ > limit) return;
    if (cb(ci, m, path) === false) return;
    const { refs, rbox } = lay.cells[ci], [a, b, c, d, e, f] = m;
    const near = rbox && invBox(a, b, c, d, e - box[0], f - box[1], box[2] - box[0], box[3] - box[1]);
    for (let i = 0; i < refs.length && n <= limit; i += 5) {
      if (rbox) { i = nextNear(rbox, near, i); if (i >= refs.length) break; }
      const k = refs[i], kb = k >= 0 && boxes[k];
      if (!kb) continue;
      const q = lay.xf[refs[i + 3]], x = refs[i + 1], y = refs[i + 2];
      const A = a * q[0] + c * q[1], B = b * q[0] + d * q[1], C = a * q[2] + c * q[3], D = b * q[2] + d * q[3], E = a * x + c * y + e, F = b * x + d * y + f;
      const kx = fwdBox(A, B, C, D, E, F, kb[0], kb[1], kb[2], kb[3]);
      const hit = (X, Y) => kx[2] + X >= box[0] && kx[0] + X <= box[2] && kx[3] + Y >= box[1] && kx[1] + Y <= box[3];
      const rep = lay.reps[refs[i + 4]];
      const sub = lay.cells[k].hidden ? path : [...path, i];
      if (!rep) { if (hit(0, 0)) go(k, [A, B, C, D, E, F], sub); continue; }
      if (rep.offs) { for (let o = 0; o < rep.offs.length && n <= limit && spin < 2e7; o += 2, spin++) { const X = a * rep.offs[o] + c * rep.offs[o + 1], Y = b * rep.offs[o] + d * rep.offs[o + 1]; if (hit(X, Y)) go(k, [A, B, C, D, E + X, F + Y], sub); } continue; }
      const g = Render.prototype.range.call({ w: box[2] - box[0], h: box[3] - box[1] }, rep, [kx[0] - box[0], kx[1] - box[1], kx[2] - box[0], kx[3] - box[1]], a, b, c, d);
      for (let v = g.j0; v <= g.j1 && n <= limit && spin < 2e7; v++) for (let u = g.i0; u <= g.i1 && n <= limit && spin < 2e7; u++, spin++) { const X = u * g.ax + v * g.bx, Y = u * g.ay + v * g.by; if (hit(X, Y)) go(k, [A, B, C, D, E + X, F + Y], sub); }
    }
  };
  go(root, [1, 0, 0, 1, 0, 0], []);
}

// The shapes under a point, smallest first.
export function pick(lay, root, visible, x, y, tol, max = 24) {
  const boxes = visibleBoxes(lay, visible), out = [];
  const near = [x - tol, y - tol, x + tol, y + tol];
  walk(lay, root, boxes, near, (ci, m, path) => {
    const c = lay.cells[ci], [a, b, cc, d, e, f] = m;
    const local = invPoint(m, x, y), k = 1 / (Math.sqrt(Math.abs(a * d - b * cc)) || 1), lt = tol * k;
    for (const l of c.layers) {
      if (!visible[l.li]) continue;
      if (local[0] < l.box[0] - lt || local[0] > l.box[2] + lt || local[1] < l.box[1] - lt || local[1] > l.box[3] + lt) continue;
      const add = (xy, area, kind) => {
        const q = new Array(xy.length);
        for (let i = 0; i < xy.length; i += 2) { q[i] = a * xy[i] + cc * xy[i + 1] + e; q[i + 1] = b * xy[i] + d * xy[i + 1] + f; }
        out.push({ li: l.li, cell: ci, path, kind, xy: q, area: area * Math.abs(a * d - b * cc) });
      };
      const R = l.rects;
      for (let i = 0; i < R.length && out.length < 4000; i += 4) {
        if (local[0] >= R[i] - lt && local[0] <= R[i + 2] + lt && local[1] >= R[i + 1] - lt && local[1] <= R[i + 3] + lt) add([R[i], R[i + 1], R[i + 2], R[i + 1], R[i + 2], R[i + 3], R[i], R[i + 3]], (R[i + 2] - R[i]) * (R[i + 3] - R[i + 1]), 'box');
      }
      for (let i = 0, from = 0; i < l.ends.length && out.length < 4000; i++) {
        const B = l.boxes, j = i * 4;
        if (local[0] >= B[j] - lt && local[0] <= B[j + 2] + lt && local[1] >= B[j + 1] - lt && local[1] <= B[j + 3] + lt) {
          const xy = l.pts.subarray(from * 2, l.ends[i] * 2);
          if (inside(xy, local[0], local[1])) { let s = 0; for (let p = 0, q = xy.length - 2; p < xy.length; q = p, p += 2) s += xy[q] * xy[p + 1] - xy[p] * xy[q + 1]; add(xy, Math.abs(s) / 2, 'polygon'); }
        }
        from = l.ends[i];
      }
      for (let i = 0, from = 0; i < l.wireEnds.length && out.length < 4000; i++) {
        const xy = l.wires.subarray(from * 2, l.wireEnds[i] * 2);
        for (let p = 0; p + 3 < xy.length; p += 2) if (segDist(xy[p], xy[p + 1], xy[p + 2], xy[p + 3], local[0], local[1]).d <= lt) { add(xy, 0, 'line'); break; }
        from = l.wireEnds[i];
      }
    }
    return out.length < 4000;
  });
  return out.sort((p, q) => p.area - q.area).slice(0, max);
}
export function invPoint(m, x, y) { const [a, b, c, d, e, f] = m, det = a * d - b * c || 1e-300; return [(d * (x - e) - c * (y - f)) / det, (a * (y - f) - b * (x - e)) / det]; }
function inside(xy, x, y) {
  let w = 0;
  for (let i = 0, j = xy.length - 2; i < xy.length; j = i, i += 2) {
    const y0 = xy[j + 1], y1 = xy[i + 1];
    if ((y0 <= y) !== (y1 <= y)) { const t = xy[j] + (y - y0) / (y1 - y0) * (xy[i] - xy[j]); if (t > x) w += y1 > y0 ? 1 : -1; }
  }
  return w !== 0;
}
function segDist(x0, y0, x1, y1, x, y) {
  const dx = x1 - x0, dy = y1 - y0, l = dx * dx + dy * dy, t = l ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / l)) : 0;
  const px = x0 + t * dx, py = y0 + t * dy;
  return { d: Math.hypot(px - x, py - y), x: px, y: py };
}

// The corner or edge nearest to a point, for the ruler: corners win.
export function snap(lay, root, visible, x, y, tol) {
  const boxes = visibleBoxes(lay, visible), box = [x - tol, y - tol, x + tol, y + tol];
  let corner = null, edge = null, budget = 400000;
  const seg = (p, q) => {
    const dc = Math.hypot(p[0] - x, p[1] - y);
    if (dc <= tol && (!corner || dc < corner.d)) corner = { d: dc, x: p[0], y: p[1] };
    const s = segDist(p[0], p[1], q[0], q[1], x, y);
    if (s.d <= tol && (!edge || s.d < edge.d)) edge = s;
  };
  walk(lay, root, boxes, box, (ci, m) => {
    const [a, b, c, d, e, f] = m, T = (px, py) => [a * px + c * py + e, b * px + d * py + f];
    for (const l of lay.cells[ci].layers) {
      if (!visible[l.li]) continue;
      const on = (x0, y0, x1, y1) => { const q = fwdBox(a, b, c, d, e, f, x0, y0, x1, y1); return q[2] >= box[0] && q[0] <= box[2] && q[3] >= box[1] && q[1] <= box[3]; };
      if (!on(...l.box)) continue;
      const R = l.rects, B = l.boxes;
      for (let i = 0; i < R.length && budget-- > 0; i += 4) if (on(R[i], R[i + 1], R[i + 2], R[i + 3])) { const q = [T(R[i], R[i + 1]), T(R[i + 2], R[i + 1]), T(R[i + 2], R[i + 3]), T(R[i], R[i + 3])]; for (let k = 0; k < 4; k++) seg(q[k], q[(k + 1) & 3]); }
      for (let i = 0, from = 0; i < l.ends.length && budget-- > 0; from = l.ends[i++]) if (on(B[i * 4], B[i * 4 + 1], B[i * 4 + 2], B[i * 4 + 3])) for (let k = from, n = l.ends[i]; k < n; k++) { const z = k + 1 < n ? k + 1 : from; seg(T(l.pts[k * 2], l.pts[k * 2 + 1]), T(l.pts[z * 2], l.pts[z * 2 + 1])); }
      for (let i = 0, from = 0; i < l.wireEnds.length && budget-- > 0; from = l.wireEnds[i++]) for (let k = from; k + 1 < l.wireEnds[i]; k++) seg(T(l.wires[k * 2], l.wires[k * 2 + 1]), T(l.wires[k * 2 + 2], l.wires[k * 2 + 3]));
    }
  }, 20000);
  const s = corner || edge;
  return s ? { x: s.x, y: s.y } : null;
}

// DEF names its placed cells; they are the last references of the top cell.
export function instName(lay, root, path) {
  const c = lay.cells[root], n = c.insts && path.length ? path[0] / 5 - (c.refs.length / 5 - c.insts.length) : -1;
  return n >= 0 ? c.insts[n] || '' : '';
}

// Names to write over the picture: text labels and the outlines of placed
// cells, both only where there is room to read them.
export function annotations(lay, root, visible, view, w, h, { labels = true, cells = false, max = 250 } = {}) {
  const s = view.scale, box = [(0 - view.tx) / s, (view.ty - h) / s, (w - view.tx) / s, view.ty / s];
  // A cell with nothing but text in it counts here, though it draws no shape.
  visibleBoxes(lay, visible);
  const boxes = lay.vb.texts || (lay.vb.texts = lay.vb.boxes.map((b, i) => b || (lay.cells[i].texts ? lay.cells[i].box : null)));
  if (!boxes[root]) return { labels: [], cells: [] };
  const out = { labels: [], cells: [] };
  walk(lay, root, boxes, box, (ci, m, path) => {
    const c = lay.cells[ci], b = boxes[ci], q = fwdBox(...m, b[0], b[1], b[2], b[3]);
    const wide = (q[2] - q[0]) * s, high = (q[3] - q[1]) * s;
    if (ci !== root && !c.hidden) {
      if (wide < 26 && high < 26) return false;
      if (cells && c.kind !== 'via' && out.cells.length < max * 2 && (path.length === 1 || Math.max(wide, high) > 160)) {
        out.cells.push({ name: c.name, inst: instName(lay, root, path), box: q, depth: path.length });
      }
    }
    // Pin names inside a cell only once the cell is big enough to be the subject.
    if (labels && (ci === root || Math.min(wide, high) > 64)) for (const t of c.labels) {
      if (out.labels.length >= max * 4) break;
      if (!visible[t.li]) continue;
      const x = m[0] * t.x + m[2] * t.y + m[4], y = m[1] * t.x + m[3] * t.y + m[5];
      if (x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]) out.labels.push({ x, y, li: t.li, text: t.text, depth: path.length });
    }
    return true;
  }, 40000);
  // Labels of the top cell matter most (they are the pins).
  out.labels.sort((a, b) => a.depth - b.depth);
  return out;
}
