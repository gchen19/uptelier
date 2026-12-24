// The picture in the Ask sheet: draw on it with a finger, a pencil or a mouse.
//
// Strokes are kept in picture pixels, not screen pixels, so they stay on the
// hole they circle while the sheet resizes for the keyboard, and they are drawn
// again at full size for the picture that is sent. One finger draws, two
// fingers zoom and move the picture, so a small feature can be circled exactly.
export const COLORS = [
  { id: 'red', name: 'Red', hex: '#ff3b30' },
  { id: 'yellow', name: 'Yellow', hex: '#ffd60a' },
  { id: 'blue', name: 'Blue', hex: '#0a84ff' },
  { id: 'green', name: 'Green', hex: '#30d158' },
];

const PEN_PX = 4;    // width on screen, at the fitted size
const MIN_MOVE = 2;  // screen px between kept points

function path(g, s) {
  const p = s.pts;
  g.beginPath();
  g.moveTo(p[0][0], p[0][1]);
  if (s.tool === 'arrow') {
    const a = p[0], b = p[p.length - 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const head = Math.min(len * 0.5, s.w * 4.5);
    const an = Math.atan2(b[1] - a[1], b[0] - a[0]);
    g.lineTo(b[0], b[1]);
    for (const d of [-0.5, 0.5]) {
      g.moveTo(b[0], b[1]);
      g.lineTo(b[0] - head * Math.cos(an + d), b[1] - head * Math.sin(an + d));
    }
    return;
  }
  if (p.length === 1) { g.lineTo(p[0][0] + 0.01, p[0][1]); return; }
  // Through the midpoints: a finger's zigzag becomes a curve.
  for (let i = 1; i < p.length - 1; i++) {
    g.quadraticCurveTo(p[i][0], p[i][1], (p[i][0] + p[i + 1][0]) / 2, (p[i][1] + p[i + 1][1]) / 2);
  }
  g.lineTo(p[p.length - 1][0], p[p.length - 1][1]);
}

export function drawStrokes(g, strokes) {
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (const s of strokes) {
    // A dark casing keeps every colour readable on light and dark pictures.
    path(g, s);
    g.strokeStyle = 'rgba(0,0,0,0.55)';
    g.lineWidth = s.w * 1.55;
    g.stroke();
    g.strokeStyle = s.color;
    g.lineWidth = s.w;
    g.stroke();
  }
}

export class Sketch {
  // host: a sized, position:relative element. onChange() after every edit.
  constructor(host, { onChange } = {}) {
    this.host = host;
    this.onChange = onChange || (() => {});
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'ask-canvas';
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', 'Picture of the view. Drag to draw on it, pinch or scroll to zoom.');
    host.appendChild(this.canvas);
    this.g = this.canvas.getContext('2d');
    this.img = null;
    this.strokes = [];
    this.tool = 'pen';
    this.color = COLORS[0].hex;
    this.zoom = 1; this.ox = 0; this.oy = 0; // on top of the fitted placement
    this.raf = 0;
    this.ac = new AbortController();
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.events();
  }
  setImage(img, strokes) {
    if (this.img && this.img !== img && this.img.close) this.img.close();
    this.img = img;
    this.strokes = strokes || [];
    this.zoom = 1; this.ox = this.oy = 0;
    this.resize();
    this.onChange();
  }
  resize() {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (w !== this.w || h !== this.h) {
      this.w = w; this.h = h; this.dpr = dpr;
      this.canvas.width = Math.max(1, Math.round(w * dpr));
      this.canvas.height = Math.max(1, Math.round(h * dpr));
    }
    this.render();
  }
  // Picture pixels -> CSS pixels of the canvas.
  place() {
    const iw = this.img ? this.img.width : 1, ih = this.img ? this.img.height : 1;
    const fit = Math.min(this.w / iw, this.h / ih) || 1;
    const k = fit * this.zoom;
    // Never let the picture leave the box.
    const lim = (size, box, o) => { const m = Math.max(0, (size - box) / 2); return Math.max(-m, Math.min(m, o)); };
    this.ox = lim(iw * k, this.w, this.ox);
    this.oy = lim(ih * k, this.h, this.oy);
    return { fit, k, x: (this.w - iw * k) / 2 + this.ox, y: (this.h - ih * k) / 2 + this.oy };
  }
  render() { if (!this.raf && !this.dead) this.raf = requestAnimationFrame(() => { this.raf = 0; this.paint(); }); }
  paint() {
    const g = this.g;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.img || !this.w || !this.h) return;
    const p = this.place();
    g.setTransform(p.k * this.dpr, 0, 0, p.k * this.dpr, p.x * this.dpr, p.y * this.dpr);
    g.imageSmoothingQuality = 'high';
    g.drawImage(this.img, 0, 0);
    g.save();
    g.beginPath(); g.rect(0, 0, this.img.width, this.img.height); g.clip();
    drawStrokes(g, this.live ? [...this.strokes, this.live] : this.strokes);
    g.restore();
  }
  at(e) {
    const r = this.canvas.getBoundingClientRect(), p = this.place();
    return [(e.clientX - r.left - p.x) / p.k, (e.clientY - r.top - p.y) / p.k];
  }
  zoomAt(cx, cy, k) {
    const r = this.canvas.getBoundingClientRect();
    const px = cx - r.left - this.w / 2, py = cy - r.top - this.h / 2;
    const z = Math.min(8, Math.max(1, this.zoom * k)), f = z / this.zoom;
    this.ox = px - (px - this.ox) * f;
    this.oy = py - (py - this.oy) * f;
    this.zoom = z;
    this.render();
  }
  events() {
    const c = this.canvas, o = { signal: this.ac.signal };
    const pts = new Map();
    let pinch = null;
    const finish = (keep) => {
      const s = this.live;
      this.live = null;
      if (s && keep) {
        const p = s.pts, k = this.place().k;
        const a = p[0], b = p[p.length - 1];
        // A tap with the arrow tool is not an arrow.
        if (s.tool !== 'arrow' || Math.hypot(b[0] - a[0], b[1] - a[1]) * k > 8) {
          if (s.tool === 'arrow') s.pts = [a, b];
          this.strokes.push(s);
          this.onChange();
        }
      }
      this.render();
    };
    c.addEventListener('pointerdown', (e) => {
      if (!this.img || e.button > 0) return;
      e.preventDefault();
      try { c.setPointerCapture(e.pointerId); } catch (_) { /* already gone */ }
      pts.set(e.pointerId, [e.clientX, e.clientY]);
      if (pts.size > 1) { finish(false); pinch = null; return; } // a second finger: this was a zoom
      const { fit } = this.place();
      this.live = { tool: this.tool, color: this.color, w: PEN_PX / fit, pts: [this.at(e)] };
      this.render();
    }, o);
    c.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, [e.clientX, e.clientY]);
      if (pts.size === 1) {
        if (!this.live) return;
        const k = this.place().k;
        const more = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
        for (const ev of more.length ? more : [e]) {
          const q = this.at(ev), last = this.live.pts[this.live.pts.length - 1];
          if (Math.hypot(q[0] - last[0], q[1] - last[1]) * k >= MIN_MOVE) this.live.pts.push(q);
        }
        this.render();
        return;
      }
      const [a, b] = [...pts.values()];
      const now = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 };
      if (pinch) {
        this.ox += now.x - pinch.x; this.oy += now.y - pinch.y;
        this.zoomAt(now.x, now.y, now.d / pinch.d);
      }
      pinch = now;
    }, o);
    const up = (e) => {
      if (!pts.delete(e.pointerId)) return;
      pinch = null;
      if (!pts.size) finish(e.type === 'pointerup');
    };
    c.addEventListener('pointerup', up, o);
    c.addEventListener('pointercancel', up, o);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * (e.deltaMode === 1 ? 16 : 1) * (e.ctrlKey ? 0.01 : 0.0015)));
    }, { ...o, passive: false });
  }
  undo() { if (this.strokes.pop()) { this.render(); this.onChange(); } }
  clear() { if (this.strokes.length) { this.strokes = []; this.render(); this.onChange(); } }
  dispose() {
    this.dead = true;
    this.ac.abort(); this.ro.disconnect();
    if (this.raf) cancelAnimationFrame(this.raf);
  }
}

// The picture with its marks, as a file to upload.
// background: what the view stands on. Some viewers draw on a clear canvas, and
// light lines on nothing are invisible to whoever opens the file.
export async function flatten(img, strokes, [w, h], background = '#fff') {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.fillStyle = background;
  g.fillRect(0, 0, w, h);
  g.setTransform(w / img.width, 0, 0, h / img.height, 0, 0);
  g.drawImage(img, 0, 0);
  drawStrokes(g, strokes);
  const blob = (type, q) => new Promise((res) => c.toBlob(res, type, q));
  let b = await blob('image/png');
  // A shaded or photographic view makes a heavy PNG; over a phone link a JPEG
  // with the same detail arrives many times sooner.
  if (!b || b.size > 3e6) b = await blob('image/jpeg', 0.9);
  if (!b) throw new Error('Could not make the picture');
  return b;
}
