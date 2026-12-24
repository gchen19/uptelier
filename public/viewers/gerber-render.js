// Draws parsed layers (gerber-board.js) on a canvas: either as coloured layers
// or as the finished board. World units are mm, y up.
//
// Every layer is painted on a scratch canvas of its own first, because a layer
// may erase parts of itself (clear polarity) and must not erase the others.
// That is several full-screen passes, too slow to repeat for every frame of a
// pinch on a dense board, so a finished picture is kept and moved around while
// the fingers do, then redrawn sharp once they stop.
import { OP, OP_LEN, INTS, NUMS, I, F } from './pcb-geom.js';

export const MASKS = {
  green: { name: 'Green', color: 'rgba(9, 92, 52, 0.76)', chip: '#14703f', silk: '#f4f4ee' },
  black: { name: 'Black', color: 'rgba(20, 21, 24, 0.9)', chip: '#1b1c20', silk: '#f4f4ee' },
  blue: { name: 'Blue', color: 'rgba(14, 56, 128, 0.79)', chip: '#1b4a9c', silk: '#f4f4ee' },
  red: { name: 'Red', color: 'rgba(150, 20, 24, 0.79)', chip: '#a8232a', silk: '#f4f4ee' },
  purple: { name: 'Purple', color: 'rgba(66, 24, 104, 0.81)', chip: '#4f2380', silk: '#f4f4ee' },
  white: { name: 'White', color: 'rgba(240, 240, 236, 0.93)', chip: '#f1f1ec', silk: '#1c1c1c' },
};
// Bare laminate is much darker than the plated copper on it, which is also what
// lets the tracks show through the solder mask.
// Holes are see-through, which on a light page would look like white ink.
const SUBSTRATE = '#7d7146', GOLD = '#e0b95f', BORE = '#2b3033';

const INNER = { dark: ['#e0a526', '#46b978', '#b680e6', '#3cbcc4', '#e883b4', '#a9b64a', '#d98a5b', '#7f95ea'], light: ['#a87400', '#1c8a4c', '#8646c4', '#0a8790', '#c23f83', '#6e7a10', '#a9551f', '#4059c4'] };
const COLORS = {
  dark: {
    'copper top': '#ea5a4c', 'copper bottom': '#4b8df0', 'mask top': '#c65bd6', 'mask bottom': '#7f7cf5', 'silk top': '#efe6c4', 'silk bottom': '#8ed8ea',
    'paste top': '#a9b2bb', 'paste bottom': '#88919c', outline: '#ffd23f', drill: '#f2f5f8', other: '#8f9aa6',
  },
  light: {
    'copper top': '#cf3a2c', 'copper bottom': '#1f62cc', 'mask top': '#a338b5', 'mask bottom': '#5a55d8', 'silk top': '#7a6a24', 'silk bottom': '#15798e',
    'paste top': '#76808b', 'paste bottom': '#5d6772', outline: '#a87b00', drill: '#22282f', other: '#7b8691',
  },
};
export function layerColor(role, dark) {
  const c = COLORS[dark ? 'dark' : 'light'];
  if (role.type === 'copper' && role.side === 'inner') { const p = INNER[dark ? 'dark' : 'light']; return p[Math.max(0, role.n - (role.stack ? 2 : 1)) % p.length]; }
  return c[role.type] || c[`${role.type} ${role.side}`] || c.other;
}

function addOps(path, ops, from, to) {
  for (let i = from; i < to; i += OP_LEN[ops[i]]) {
    switch (ops[i]) {
      case OP.MOVE: path.moveTo(ops[i + 1], ops[i + 2]); break;
      case OP.LINE: path.lineTo(ops[i + 1], ops[i + 2]); break;
      case OP.ARC: path.arc(ops[i + 1], ops[i + 2], ops[i + 3], ops[i + 4], ops[i + 5], ops[i + 5] < ops[i + 4]); break;
      case OP.CLOSE: path.closePath(); break;
      default: path.moveTo(ops[i + 1] + ops[i + 3], ops[i + 2]); path.arc(ops[i + 1], ops[i + 2], ops[i + 3], 0, Math.PI * 2); path.closePath();
    }
  }
}

// Objects -> runs of one polarity. A run is a list of pieces: up to CHUNK
// neighbouring objects in one path, with their box. Small paths rasterise much
// faster than one enormous one, and pieces off the screen can be skipped.
const CHUNK = 24;

function buildRuns(layer, pick = null) {
  const runs = [];
  let run = null, open = null;
  const { ops, ints, nums, count } = layer;
  for (let k = 0; k < count; k++) {
    if (pick && !pick(k)) continue;
    const p = k * INTS, q = k * NUMS, f = ints[p + I.FLAGS], dark = !!(f & F.DARK);
    if (!run || run.dark !== dark) { run = { dark, pieces: [] }; runs.push(run); open = new Map(); }
    const w = f & F.STROKE ? nums[q + 4] : -1; // -1: filled
    let c = open.get(w);
    if (!c || c.n >= CHUNK) { c = { w, n: 0, path: new Path2D(), x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }; open.set(w, c); run.pieces.push(c); }
    c.n++;
    if (nums[q] < c.x0) c.x0 = nums[q];
    if (nums[q + 1] < c.y0) c.y0 = nums[q + 1];
    if (nums[q + 2] > c.x1) c.x1 = nums[q + 2];
    if (nums[q + 3] > c.y1) c.y1 = nums[q + 3];
    addOps(c.path, ops, ints[p], ints[p + 1]);
  }
  return runs;
}

// see: the world rectangle on screen; hair: the thinnest line worth drawing.
export function paintRuns(g, runs, color, hair, { erase = false, see = null } = {}) {
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.fillStyle = g.strokeStyle = color;
  for (const r of runs) {
    g.globalCompositeOperation = r.dark !== erase ? 'source-over' : 'destination-out';
    for (const c of r.pieces) {
      if (see && (c.x1 < see[0] - hair || c.x0 > see[2] + hair || c.y1 < see[1] - hair || c.y0 > see[3] + hair)) continue;
      if (c.w < 0) g.fill(c.path, 'nonzero');
      else { g.lineWidth = Math.max(c.w, hair); g.stroke(c.path); }
    }
  }
  g.globalCompositeOperation = 'source-over';
}

export class BoardRenderer {
  constructor(board, colors, dark) {
    this.board = board;
    this.colors = colors;
    this.dark = dark;
    this.runs = new Map();
    this.scratch = [];
    this.picture = null;    // { canvas, scale, tx, ty, key } the last sharp picture
    this.overview = null;   // the same for the whole board, for the edges of a pan
    this.objects = board.layers.reduce((n, l) => n + l.count, 0);
    this.cost = 0;
    this.edge = null;
    if (board.outline) {
      this.edge = new Path2D();
      for (const pts of board.outline) {
        this.edge.moveTo(pts[0], pts[1]);
        for (let i = 2; i < pts.length; i += 2) this.edge.lineTo(pts[i], pts[i + 1]);
        this.edge.closePath();
      }
    }
    const b = board.box || board.bounds || [0, 0, 1, 1];
    this.mirrorAt = b[0] + b[2]; // x -> mirrorAt - x
  }
  _runs(layer) {
    let r = this.runs.get(layer);
    if (!r) { r = buildRuns(layer); this.runs.set(layer, r); }
    return r;
  }
  _canvas(n, w, h) {
    let c = this.scratch[n];
    if (!c) { c = document.createElement('canvas'); this.scratch[n] = c; }
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
    g.clearRect(0, 0, w, h);
    return g;
  }
  // Paint the whole picture at a view into scratch canvas 0.
  _render(v, w, h, look) {
    const s = v.scale * v.dpr, hair = 0.9 / s;
    // What is on screen, in the board's own coordinates.
    const [a, b, c, d] = v.visible || [-Infinity, -Infinity, Infinity, Infinity];
    this.see = look.side === 'bottom' ? [this.mirrorAt - c, b, this.mirrorAt - a, d] : [a, b, c, d];
    const place = (g) => {
      g.setTransform(s, 0, 0, -s, v.tx * v.dpr, v.ty * v.dpr);
      if (look.side === 'bottom') g.transform(-1, 0, 0, 1, this.mirrorAt, 0);
      return g;
    };
    const out = this._canvas(0, w, h);
    const lay = (n) => place(this._canvas(n, w, h));
    const put = (n, op = 'source-over', alpha = 1) => {
      out.save();
      out.setTransform(1, 0, 0, 1, 0, 0);
      out.globalCompositeOperation = op;
      out.globalAlpha = alpha;
      out.drawImage(this.scratch[n], 0, 0);
      out.restore();
    };
    if (look.mode === 'board') this._board(place(out), lay, put, hair, look);
    else this._layers(lay, put, hair, look);
    return out.canvas;
  }
  _erase(g, layer, hair, lay) {
    const runs = this._runs(layer);
    if (runs.every((r) => r.dark)) { paintRuns(g, runs, '#000', hair, { erase: true, see: this.see }); return; }
    const t = lay(2);
    paintRuns(t, runs, '#000', hair, { see: this.see });
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalCompositeOperation = 'destination-out';
    g.drawImage(t.canvas, 0, 0);
    g.restore();
  }
  _board(out, lay, put, hair, look) {
    const of = (type) => this.board.layers.filter((l) => l.role.type === type && l.role.side === look.side);
    const mask = MASKS[look.mask] || MASKS.green;
    out.fillStyle = SUBSTRATE;
    out.fill(this.edge, 'evenodd');
    for (const l of of('copper')) { paintRuns(lay(1), this._runs(l), GOLD, hair, { see: this.see }); put(1, 'source-atop'); }
    const masks = of('mask');
    if (masks.length) {
      const g = lay(1);
      g.fillStyle = mask.color;
      g.fill(this.edge, 'evenodd');
      for (const l of masks) this._erase(g, l, hair, lay);
      put(1, 'source-atop');
    }
    for (const l of of('silk')) {
      const g = lay(1);
      paintRuns(g, this._runs(l), mask.silk, hair, { see: this.see });
      for (const m of masks) this._erase(g, m, hair, lay); // fabs keep ink off the pads
      put(1, 'source-atop');
    }
    for (const l of this.board.layers) {
      if (l.role.type !== 'drill') continue;
      if (this.dark) this._erase(out, l, hair, lay);
      else { paintRuns(lay(1), this._runs(l), BORE, hair, { see: this.see }); put(1, 'source-atop'); }
    }
  }
  _layers(lay, put, hair, look) {
    const order = this.board.layers.filter((l) => look.visible.has(l.file)).reverse();
    if (look.side === 'bottom') order.reverse();
    // The edge and the holes belong on top whichever side is up.
    order.sort((a, b) => over(a) - over(b));
    for (const l of order) {
      paintRuns(lay(1), this._runs(l), layerColor(l.role, this.dark), hair, { see: this.see });
      put(1, 'source-over', /^(copper|mask|paste)$/.test(l.role.type) ? 0.78 : 1);
    }
  }
  // The things of one net (or one object) for the highlight. What a layer
  // erases after them stays erased, or a pour would cover the whole board.
  pickPaths(test, layers) {
    return layers.map((l) => {
      let any = false;
      const runs = buildRuns(l, (k) => {
        const dark = !!(l.ints[k * INTS + I.FLAGS] & F.DARK);
        if (dark && test(l, k)) { any = true; return true; }
        return any && !dark;
      });
      return { layer: l, runs };
    }).filter((x) => x.runs.length);
  }
  // Paint picked things over the picture. color(layer) -> css colour.
  highlight(g, v, look, picked, color, hair) {
    const w = g.canvas.width, h = g.canvas.height, s = v.scale * v.dpr;
    const [a, b, c, d] = v.visible;
    const see = look.side === 'bottom' ? [this.mirrorAt - c, b, this.mirrorAt - a, d] : [a, b, c, d];
    // The layer nearest the viewer last.
    const far = (l) => (l.role.side === look.side ? 2 : l.role.side === 'inner' ? 1 : 0);
    for (const { layer, runs } of [...picked].sort((x, y) => far(x.layer) - far(y.layer))) {
      const t = this._canvas(1, w, h);
      t.setTransform(s, 0, 0, -s, v.tx * v.dpr, v.ty * v.dpr);
      if (look.side === 'bottom') t.transform(-1, 0, 0, 1, this.mirrorAt, 0);
      paintRuns(t, runs, color(layer), hair / s, { see });
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.drawImage(t.canvas, 0, 0);
    }
  }
  // Draw into the visible canvas. Returns true when what is on screen is only
  // the moved picture and a sharp one is due.
  draw(g, v, look, { sharp = false } = {}) {
    const W = g.canvas.width, H = g.canvas.height;
    const p = this.picture;
    const same = p && p.key === look.key && p.w === W && p.h === H;
    const still = same && p.scale === v.scale && p.tx === v.tx && p.ty === v.ty;
    const heavy = this.cost > 9 || this.objects > 4000;
    let due = false;
    if (!still) {
      if (same && heavy && !sharp) due = true;
      else {
        const t = performance.now();
        this._render(v, W, H, look);
        this.cost = performance.now() - t;
        this.picture = { canvas: this.scratch[0], scale: v.scale, tx: v.tx, ty: v.ty, key: look.key, w: W, h: H };
      }
    }
    g.save();
    if (due && this.overview && this.overview.key === look.key) this._blit(g, this.overview, v);
    this._blit(g, this.picture, v, due);
    g.restore();
    return due;
  }
  _blit(g, p, v, erase = false) {
    const k = v.scale / p.scale;
    g.setTransform(k, 0, 0, k, (v.tx - p.tx * k) * v.dpr, (v.ty - p.ty * k) * v.dpr);
    if (erase) g.clearRect(0, 0, p.w, p.h);
    if (erase && this.colors.bg) { g.fillStyle = this.colors.bg; g.fillRect(0, 0, p.w, p.h); }
    g.drawImage(p.canvas, 0, 0);
  }
  // Keep a copy of the current picture for the parts a pan uncovers.
  keepOverview() {
    const p = this.picture;
    if (!p) return;
    const k = Math.min(1, 1400 / Math.max(p.w, p.h));
    const c = (this.overview && this.overview.canvas) || document.createElement('canvas');
    c.width = Math.round(p.w * k); c.height = Math.round(p.h * k);
    c.getContext('2d').drawImage(p.canvas, 0, 0, c.width, c.height);
    // Its own scale, so that _blit can treat it like any other picture.
    this.overview = { ...p, canvas: c, scale: p.scale * k, tx: p.tx * k, ty: p.ty * k, w: c.width, h: c.height };
  }
  dispose() {
    // iOS keeps canvas memory until it is told otherwise.
    for (const c of [...this.scratch, this.overview && this.overview.canvas]) if (c) { c.width = 0; c.height = 0; }
    this.scratch = []; this.picture = null; this.overview = null; this.runs.clear();
  }
}
const over = (l) => (l.role.type === 'outline' ? 1 : l.role.type === 'drill' ? 2 : 0);

