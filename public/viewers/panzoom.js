// A canvas you can pan and zoom with fingers, mouse, trackpad or keyboard. The
// 2D viewers (drawings, gerbers, chip layout, …) draw into it in world units.
//
//   const pz = new PanZoom(body, { draw(ctx2d, view), bounds, flipY, background });
//   view: { scale, tx, ty, width, height, dpr, toWorld(px, py), toScreen(x, y), visible }
//   visible = world rectangle on screen [minX, minY, maxX, maxY], for culling.
//
// draw() is called at most once per frame, with the canvas transform already set
// to world units (y up when flipY). Lines: use `1 / view.scale` for a hairline.
export class PanZoom {
  constructor(body, { draw, bounds, flipY = true, background = null, onTap = null, maxZoom = 1e4 }) {
    this.body = body;
    this.draw = draw;
    this.flipY = flipY;
    this.background = background;
    this.onTap = onTap;
    this.maxZoom = maxZoom;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'pz-canvas';
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('role', 'img');
    body.appendChild(this.canvas);
    this.g = this.canvas.getContext('2d');
    this.ac = new AbortController();
    this.raf = 0;
    this.scale = 1; this.tx = 0; this.ty = 0;
    this.fitted = true; // stays fitted through a resize until the user moves it
    this.setBounds(bounds, false);
    this.ro = new ResizeObserver(() => this._resize());
    this.ro.observe(body);
    this._resize();
    this._events();
  }
  // [minX, minY, maxX, maxY]; an empty or broken box becomes a unit square.
  setBounds(b, refit = true) {
    this.b = b && b.every(Number.isFinite) && b[2] >= b[0] && b[3] >= b[1] ? b : [0, 0, 1, 1];
    if (refit) this.fit();
  }
  _resize() {
    const r = this.body.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width)), h = Math.max(1, Math.round(r.height));
    if (w === this.w && h === this.h) return;
    const cx = this.w ? this._inv(this.w / 2, this.h / 2) : null;
    this.w = w; this.h = h;
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.canvas.style.width = w + 'px';
    this.canvas.style.height = h + 'px';
    if (this.fitted || !cx) this.fit();
    else { this._center(cx[0], cx[1]); this.render(); }
  }
  _fitScale() {
    const bw = this.b[2] - this.b[0], bh = this.b[3] - this.b[1];
    const m = 0.92;
    const sx = bw > 0 ? this.w / bw : Infinity, sy = bh > 0 ? this.h / bh : Infinity;
    const s = Math.min(sx, sy) * m;
    return Number.isFinite(s) && s > 0 ? s : 1;
  }
  _center(x, y) {
    this.tx = this.w / 2 - x * this.scale;
    this.ty = this.h / 2 + (this.flipY ? y : -y) * this.scale;
  }
  fit() {
    this.scale = this._fitScale();
    this._center((this.b[0] + this.b[2]) / 2, (this.b[1] + this.b[3]) / 2);
    this.fitted = true;
    this.render();
  }
  // Show a world rectangle.
  show(box, margin = 0.8) {
    const bw = Math.max(box[2] - box[0], 1e-12), bh = Math.max(box[3] - box[1], 1e-12);
    this.scale = this._clamp(Math.min(this.w / bw, this.h / bh) * margin);
    this._center((box[0] + box[2]) / 2, (box[1] + box[3]) / 2);
    this.fitted = false;
    this.render();
  }
  _clamp(s) { const f = this._fitScale(); return Math.min(f * this.maxZoom, Math.max(f * 0.2, s)); }
  zoomAt(px, py, k) {
    const s = this._clamp(this.scale * k);
    const r = s / this.scale;
    this.tx = px - (px - this.tx) * r;
    this.ty = py - (py - this.ty) * r;
    this.scale = s;
    this.fitted = false;
    this.render();
  }
  panBy(dx, dy) { this.tx += dx; this.ty += dy; this.fitted = false; this.render(); }
  _inv(px, py) { return [(px - this.tx) / this.scale, ((py - this.ty) / this.scale) * (this.flipY ? -1 : 1)]; }
  toWorld(px, py) { return this._inv(px, py); }
  toScreen(x, y) { return [x * this.scale + this.tx, (this.flipY ? -y : y) * this.scale + this.ty]; }
  view() {
    const a = this._inv(0, 0), c = this._inv(this.w, this.h);
    return {
      scale: this.scale, tx: this.tx, ty: this.ty, width: this.w, height: this.h, dpr: this.dpr,
      toWorld: (x, y) => this._inv(x, y), toScreen: (x, y) => this.toScreen(x, y),
      visible: [Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.max(a[0], c[0]), Math.max(a[1], c[1])],
    };
  }
  render() { if (!this.raf && !this.dead) this.raf = requestAnimationFrame(() => { this.raf = 0; this.paint(); }); }
  paint() {
    if (this.dead) return;
    const g = this.g;
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (this.background) { g.fillStyle = this.background; g.fillRect(0, 0, this.canvas.width, this.canvas.height); } else g.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const s = this.scale * this.dpr;
    g.setTransform(s, 0, 0, this.flipY ? -s : s, this.tx * this.dpr, this.ty * this.dpr);
    this.draw(g, this.view());
  }
  _events() {
    const c = this.canvas, o = { signal: this.ac.signal };
    const pts = new Map();
    let pinch = null, down = null, lastTap = 0, tapAt = [0, 0];
    const at = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    c.style.touchAction = 'none';
    c.addEventListener('pointerdown', (e) => {
      if (e.button > 1) return;
      try { c.setPointerCapture(e.pointerId); } catch (_) { /* pointer already gone */ }
      const p = at(e);
      pts.set(e.pointerId, p);
      down = pts.size === 1 ? { p, t: performance.now(), moved: false } : null;
      pinch = null;
    }, o);
    c.addEventListener('pointermove', (e) => {
      const prev = pts.get(e.pointerId);
      if (!prev) return;
      const p = at(e);
      if (pts.size === 1) {
        if (down && !down.moved && Math.hypot(p[0] - down.p[0], p[1] - down.p[1]) < 5) return;
        if (down) down.moved = true;
        this.panBy(p[0] - prev[0], p[1] - prev[1]);
        pts.set(e.pointerId, p);
        return;
      }
      pts.set(e.pointerId, p);
      const [a, b] = [...pts.values()];
      const now = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, c: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
      if (pinch) { this.panBy(now.c[0] - pinch.c[0], now.c[1] - pinch.c[1]); this.zoomAt(now.c[0], now.c[1], now.d / pinch.d); }
      pinch = now;
    }, o);
    const up = (e) => {
      if (!pts.delete(e.pointerId)) return;
      pinch = null;
      if (e.type === 'pointerup' && down && !down.moved && performance.now() - down.t < 350) {
        const now = performance.now();
        // Two quick taps on two things (a pin, then its neighbour) are two taps.
        if (now - lastTap < 300 && Math.hypot(down.p[0] - tapAt[0], down.p[1] - tapAt[1]) < 24) { this.zoomAt(down.p[0], down.p[1], 2.5); lastTap = 0; } else {
          lastTap = now;
          tapAt = down.p;
          if (this.onTap) this.onTap(this._inv(down.p[0], down.p[1]), down.p);
        }
      }
      down = null;
    };
    c.addEventListener('pointerup', up, o);
    c.addEventListener('pointercancel', up, o);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const [x, y] = at(e);
      const unit = e.deltaMode === 1 ? 16 : 1;
      this.zoomAt(x, y, Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0015)));
    }, { ...o, passive: false });
    c.addEventListener('keydown', (e) => {
      const k = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[e.key];
      if (k) this.panBy(k[0], k[1]);
      else if (e.key === '+' || e.key === '=') this.zoomAt(this.w / 2, this.h / 2, 1.4);
      else if (e.key === '-') this.zoomAt(this.w / 2, this.h / 2, 1 / 1.4);
      else if (e.key === '0' || e.key === 'f') this.fit();
      else return;
      e.preventDefault();
    }, o);
  }
  state() { const [x, y] = this._inv(this.w / 2, this.h / 2); return this.fitted ? null : { x, y, scale: this.scale }; }
  restore(s) {
    if (!s || !Number.isFinite(s.scale)) return;
    this.scale = this._clamp(s.scale);
    this._center(s.x, s.y);
    this.fitted = false;
    // Nothing of the new version is there any more: show all of it, not nothing.
    const v = this.view().visible, b = this.b;
    if (v[0] > b[2] || v[2] < b[0] || v[1] > b[3] || v[3] < b[1]) this.fit(); else this.render();
  }
  snapshot() { this.paint(); return new Promise((res, rej) => this.canvas.toBlob((b) => (b ? res(b) : rej(new Error('No picture'))), 'image/png')); }
  dispose() { this.dead = true; this.ac.abort(); this.ro.disconnect(); if (this.raf) cancelAnimationFrame(this.raf); this.canvas.remove(); }
}
