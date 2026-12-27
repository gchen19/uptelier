// SVG pictures. The file is only ever an <img>: there its scripts, links and
// external references are dead. The <img> is painted into the shared pan and zoom
// canvas, which redraws it as vectors at every zoom.
import { PanZoom } from './panzoom.js';
import { prepareSvg, repeatsTooMuch } from './svg-parse.js';

const BG = { light: '#ffffff', dark: '#16181d' };
const source = (msg) => Object.assign(new Error(msg), { useSource: true });

export async function mount(body, ctx) {
  if (ctx.size > 40 * 1024 * 1024) throw new Error('This SVG is too large to draw (over 40 MB)');
  const raw = await ctx.text();
  const p = prepareSvg(raw);
  if (!p) throw source('No drawing found in this SVG; showing the text');
  if (repeatsTooMuch(raw)) throw source('This SVG repeats its parts millions of times and would stop this page; showing the text');
  const url = URL.createObjectURL(new Blob([p.text], { type: 'image/svg+xml' }));
  const img = new Image();
  img.decoding = 'async';
  try {
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; ctx.signal.addEventListener('abort', rej, { once: true }); img.src = url; });
  } catch (_) {
    URL.revokeObjectURL(url);
    if (ctx.signal.aborted) return { dispose() {} };
    // An inert parse, only to say where the mistake is.
    const e = new DOMParser().parseFromString(p.text, 'image/svg+xml').querySelector('parsererror');
    const at = e && /line (\d+)/.exec(e.textContent);
    throw source(`This SVG has a mistake${at ? ` near line ${at[1]}` : ''}; showing the text`);
  }

  const st = ctx.state || {};
  let bg = st.bg || pickBackground();
  // What shows best behind it: light, unless it is transparent with pale drawing.
  function pickBackground() {
    try {
      const n = 64, c = document.createElement('canvas');
      c.width = c.height = n;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, 0, 0, n, n);
      const d = g.getImageData(0, 0, n, n).data;
      let a = 0, l = 0;
      for (let i = 0; i < d.length; i += 4) { a += d[i + 3]; l += d[i + 3] * (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]); }
      return a && a < 255 * n * n * 0.98 && l / a > 175 ? 'dark' : 'light';
    } catch (_) { return 'light'; }
  }

  const { width: w, height: h } = p;
  let slow = false, cache = null, timer = 0, settled = true;
  function backdrop(g, v) {
    g.save();
    if (bg === 'checker') {
      const s = 10 / v.scale, [x0, y0, x1, y1] = v.visible;
      g.beginPath(); g.rect(0, 0, w, h); g.clip();
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, w, h);
      g.fillStyle = '#d4d7dc';
      for (let j = Math.max(0, Math.floor(y0 / s)); j * s < Math.min(h, y1); j++) for (let i = Math.max(0, Math.floor(x0 / s)); i * s < Math.min(w, x1); i++) if ((i + j) & 1) g.fillRect(i * s, j * s, s, s);
    } else { g.fillStyle = BG[bg]; g.fillRect(0, 0, w, h); }
    g.restore();
  }
  const pz = new PanZoom(body, {
    bounds: [0, 0, w, h], flipY: false, maxZoom: 200,
    draw(g, v) {
      backdrop(g, v);
      // A heavy drawing: move the last picture while the fingers are down, and
      // draw it properly once they rest.
      if (slow && cache && !settled) { const c = cache; g.drawImage(c.el, c.x, c.y, c.w, c.h); return; }
      const t = performance.now();
      if (!slow) g.drawImage(img, 0, 0, w, h);
      else {
        const el = (cache && cache.el) || document.createElement('canvas');
        el.width = Math.round(v.width * v.dpr); el.height = Math.round(v.height * v.dpr);
        const q = el.getContext('2d');
        q.setTransform(v.scale * v.dpr, 0, 0, v.scale * v.dpr, v.tx * v.dpr, v.ty * v.dpr);
        q.drawImage(img, 0, 0, w, h);
        const [x0, y0, x1, y1] = v.visible;
        cache = { el, x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
        g.drawImage(el, x0, y0, x1 - x0, y1 - y0);
      }
      if (performance.now() - t > 24) slow = true;
    },
  });
  const render = pz.render.bind(pz);
  pz.render = () => {
    if (slow && cache) { settled = false; clearTimeout(timer); timer = setTimeout(() => { settled = true; render(); }, 140); }
    render();
  };
  pz.canvas.setAttribute('aria-label', ctx.name);
  pz.restore(st.view);

  const buttons = {};
  const set = (k) => { bg = k; for (const [n, b] of Object.entries(buttons)) b.setAttribute('aria-pressed', String(n === k)); pz.render(); };
  ctx.button({ label: 'Fit', onClick: () => pz.fit() });
  for (const [k, label] of [['light', 'Light'], ['dark', 'Dark'], ['checker', 'Checker']]) buttons[k] = ctx.button({ label, title: `${label} background`, pressed: bg === k, onClick: () => set(k) });
  ctx.status(p.label);

  return {
    dispose() { clearTimeout(timer); pz.dispose(); img.src = ''; URL.revokeObjectURL(url); cache = null; },
    state: () => ({ bg, view: pz.state() }),
    async snapshot() {
      settled = true;
      try { return await pz.snapshot(); } catch (_) {
        // Embedded HTML makes a picture from a blob URL unreadable; one from a
        // data URL is allowed.
        const im = new Image();
        im.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(p.text)}`;
        await im.decode();
        const v = pz.view(), c = document.createElement('canvas');
        c.width = Math.round(v.width * v.dpr); c.height = Math.round(v.height * v.dpr);
        const g = c.getContext('2d');
        g.setTransform(v.scale * v.dpr, 0, 0, v.scale * v.dpr, v.tx * v.dpr, v.ty * v.dpr);
        backdrop(g, v); g.drawImage(im, 0, 0, w, h);
        return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('No picture'))), 'image/png'));
      }
    },
    context() {
      const v = pz.view();
      if (pz.fitted) return `the whole drawing (${p.label})`;
      const pc = (x, n) => Math.round(Math.max(0, Math.min(1, x / n)) * 100);
      return `the part from ${pc(v.visible[0], w)}% to ${pc(v.visible[2], w)}% across and ${pc(v.visible[1], h)}% to ${pc(v.visible[3], h)}% down (${p.label})`;
    },
  };
}
