// The Smith chart: reflection coefficients in the unit disc over the usual
// circles of constant resistance and reactance. Zooms and pans like the other
// 2D viewers; a tap puts the active marker on the nearest measured point.
import { PanZoom } from './panzoom.js';
import { SLOTS, onTheme, themeOf } from './plot-chart.js';

const R = [0.2, 0.5, 1, 2, 5];
const FINE = [0.1, 0.3, 0.4, 0.7, 1.5, 3, 4, 10, 20];

export class Smith {
  // traces: [{ key, label, slot, re, im }], freq shared
  constructor(host, { names, onPick }) {
    this.host = host;
    this.names = names;
    this.traces = [];
    this.cursors = [];
    this.active = 0;
    this.focus = null;
    this.theme = themeOf(host);
    this.pz = new PanZoom(host, { bounds: [-1.12, -1.08, 1.12, 1.08], maxZoom: 400, draw: (g, v) => this.draw(g, v), onTap: (w) => this.tap(w, onPick) });
    this.pz.canvas.setAttribute('aria-label', 'Smith chart. Drag to move, pinch or scroll to zoom, tap a curve to place the marker.');
    this.offTheme = onTheme(() => { this.theme = themeOf(host); this.pz.render(); });
  }
  set(o) { Object.assign(this, o); this.pz.render(); }
  tap([x, y], onPick) {
    let best = null, d = Infinity;
    for (const t of this.traces) {
      if (this.focus && t.key !== this.focus && this.traces.some((q) => q.key === this.focus)) continue;
      for (let i = 0; i < t.re.length; i++) { const k = (t.re[i] - x) ** 2 + (t.im[i] - y) ** 2; if (k < d) { d = k; best = i; } }
    }
    if (best !== null) onPick(this.freq[best]);
  }
  index(f) {
    let lo = 0, hi = this.freq.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.freq[m] < f) lo = m + 1; else hi = m; }
    if (lo > 0 && (lo === this.freq.length || f - this.freq[lo - 1] <= this.freq[lo] - f)) lo--;
    return lo;
  }
  draw(g, v) {
    const T = this.theme, dpr = v.dpr, px = T.px;
    // Everything in screen pixels: hairlines and text stay crisp at any zoom.
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = T.bg; g.fillRect(0, 0, v.width, v.height);
    const S = (x, y) => v.toScreen(x, y), k = v.scale;
    const [cx, cy] = S(0, 0);
    const circle = (x, y, r) => { const p = S(x, y); g.beginPath(); g.arc(p[0], p[1], r * k, 0, 7); g.stroke(); };
    g.save();
    g.beginPath(); g.arc(cx, cy, k, 0, 7); g.clip();
    g.strokeStyle = T.border; g.lineWidth = 1;
    const family = (list) => { for (const r of list) { circle(r / (1 + r), 0, 1 / (1 + r)); circle(1, 1 / r, 1 / r); circle(1, -1 / r, 1 / r); } };
    if (k > 420) { g.globalAlpha = 0.45; family(FINE); }
    g.globalAlpha = 1; family(R);
    g.beginPath(); g.moveTo(cx - k, cy); g.lineTo(cx + k, cy); g.stroke();
    g.restore();
    g.strokeStyle = T.dim; g.lineWidth = 1.2; circle(0, 0, 1);

    g.font = `${px}px ${T.font}`; g.fillStyle = T.dim; g.textBaseline = 'alphabetic';
    for (const r of [0, ...R]) {
      const p = S((r - 1) / (r + 1), 0);
      if (k > 100 || r === 0 || r === 1) { g.textAlign = 'left'; g.fillText(String(r), p[0] + 3, p[1] - 3); }
    }
    g.textBaseline = 'middle';
    for (const x of R) for (const s of [1, -1]) {
      // Where the reactance circle meets the rim.
      const a = 2 * Math.atan(1 / x), p = S(Math.cos(a) * 1.02, s * Math.sin(a) * 1.02);
      g.textAlign = Math.cos(a) > 0.2 ? 'left' : Math.cos(a) < -0.2 ? 'right' : 'center';
      g.fillText(`${s > 0 ? '' : '−'}j${x}`, p[0], p[1] - (Math.abs(Math.cos(a)) <= 0.2 ? s * px * 0.6 : 0));
    }
    g.textAlign = 'left'; g.textBaseline = 'alphabetic';

    const order = [...this.traces.filter((t) => t.key !== this.focus), ...this.traces.filter((t) => t.key === this.focus)];
    g.lineJoin = 'round';
    for (const t of order) {
      g.globalAlpha = this.focus && t.key !== this.focus ? 0.25 : 1;
      g.strokeStyle = T.series[t.slot % SLOTS]; g.lineWidth = t.key === this.focus ? 2.6 : 1.8;
      g.beginPath();
      let pen = false, lx = 0, ly = 0;
      for (let i = 0; i < t.re.length; i++) {
        if (!Number.isFinite(t.re[i]) || !Number.isFinite(t.im[i])) { pen = false; continue; }
        const p = S(t.re[i], t.im[i]);
        if (pen && i < t.re.length - 1 && Math.abs(p[0] - lx) < 0.4 && Math.abs(p[1] - ly) < 0.4) continue;
        if (pen) g.lineTo(p[0], p[1]); else { g.moveTo(p[0], p[1]); pen = true; }
        [lx, ly] = p;
      }
      g.stroke();
      // A ring where the sweep starts, so the direction can be read.
      if (t.re.length) { const p = S(t.re[0], t.im[0]); g.beginPath(); g.arc(p[0], p[1], 3, 0, 7); g.fillStyle = T.bg; g.fill(); g.lineWidth = 1.6; g.stroke(); }
      g.globalAlpha = 1;
    }
    this.cursors.forEach((c, n) => {
      const i = this.index(c.x), on = n === this.active;
      for (const t of this.traces) {
        if (this.focus && t.key !== this.focus) continue;
        const p = S(t.re[i], t.im[i]);
        g.beginPath(); g.arc(p[0], p[1], 5, 0, 7);
        g.fillStyle = T.series[t.slot % SLOTS]; g.fill(); g.lineWidth = 2; g.strokeStyle = T.bg; g.stroke();
        const w = Math.max(px * 1.6, g.measureText(this.names[n]).width + 10), h = px * 1.5;
        g.fillStyle = on ? T.accent : T.text;
        g.beginPath();
        if (g.roundRect) g.roundRect(p[0] + 7, p[1] - h - 5, w, h, 4); else g.rect(p[0] + 7, p[1] - h - 5, w, h);
        g.fill();
        g.fillStyle = T.bg; g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(this.names[n], p[0] + 7 + w / 2, p[1] - 5 - h / 2 + 0.5);
        g.textAlign = 'left'; g.textBaseline = 'alphabetic';
      }
    });
  }
  get canvas() { return this.pz.canvas; }
  paint() { this.pz.paint(); }
  dispose() { this.offTheme(); this.pz.dispose(); }
}
