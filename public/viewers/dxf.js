// DXF drawings: painted on the shared pan/zoom canvas from the flat list
// dxf-parse.js makes. Layers can be hidden, layouts (sheets) picked, distances
// and diameters measured.
import { PanZoom } from './panzoom.js';
import { formatLength, trim } from './mesh-tools.js';
import { SNAP, hatchDash } from './dxf-parse.js';

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; if (tag === 'button') e.type = 'button'; return e; };
const TAP = 16; // px a tap may be off a point and still snap to it

export async function mount(body, ctx) {
  await Promise.all([ctx.css('stage3d.css'), ctx.css('dxf.css')]);
  const bytes = await ctx.bytes();
  if (!bytes.byteLength) throw new Error('This file is empty.');
  const doc = await parse(body, ctx, bytes);
  const { spaces } = doc;
  if (!spaces.some((s) => s.batches.length || s.texts.length || s.hatches.length)) throw new Error(doc.cut ? 'This DXF is cut off before anything is drawn. It may still be being written, or the transfer stopped.' : 'This drawing is empty: it has no lines or text this viewer can show.');
  const drawn = new Path(spaces);

  const root = el('div', 's3'), main = el('div', 's3-main'), view = el('div', 's3-view dx-view'), panel = el('div', 's3-panel');
  panel.hidden = true;
  main.append(view, panel);
  root.append(main);
  body.append(root);

  const hidden = new Set(doc.layers.filter((l) => !l.on).map((l) => l.name));
  const st = { space: 0, panel: null, picks: [], other: false };
  // The unit button switches between the drawing's own unit and the other system.
  const other = /^(in|ft|yd|mi|mil|µin)$/.test(doc.unit) ? 'mm' : 'in';
  // Model space, unless it is empty and the drawing lives on a sheet.
  if (!spaces[0].batches.length && !spaces[0].texts.length && spaces.length > 1) st.space = 1;
  const space = () => spaces[st.space];
  const sheetLabel = () => (space().paper ? space().name : 'Model space');
  const unit = () => (space().paper ? '' : doc.unit);
  const len = (v) => formatLength(v, unit(), { to: st.other ? other : '', keep: true });

  // ---- painting ------------------------------------------------------------
  let theme;
  const readTheme = () => {
    const css = getComputedStyle(root), v = (n) => css.getPropertyValue(n).trim();
    const probe = el('span'); probe.style.color = 'var(--bg)'; root.append(probe);
    const bg = (getComputedStyle(probe).color.match(/[\d.]+/g) || [0, 0, 0]).slice(0, 3).map(Number);
    probe.remove();
    theme = { bg: v('--bg'), bgRgb: bg, light: lum(bg) > 0.4, text: v('--text'), surface: v('--surface'), accent: v('--accent-hub'), inks: new Map() };
  };
  readTheme();
  // A drawing's colours assume a black (sometimes white) sheet. Keep the hue but
  // move it until it can be read on this one.
  const ink = (c) => {
    if (c < 0) return theme.text;
    let s = theme.inks.get(c);
    if (!s) {
      let rgb = [(c >> 16) & 255, (c >> 8) & 255, c & 255];
      const to = theme.light ? 0 : 255, back = lum(theme.bgRgb);
      for (let i = 0; i < 14; i++) {
        const l = lum(rgb);
        if ((Math.max(l, back) + 0.05) / (Math.min(l, back) + 0.05) >= 2.6) break;
        rgb = rgb.map((x) => x + (to - x) * 0.14);
      }
      theme.inks.set(c, (s = `rgb(${rgb.map(Math.round).join(',')})`));
    }
    return s;
  };

  function bounds(s) {
    let b = [Infinity, Infinity, -Infinity, -Infinity];
    const add = (all) => { for (const [k, v] of Object.entries(s.bounds)) if (all || !hidden.has(k)) b = [Math.min(b[0], v[0]), Math.min(b[1], v[1]), Math.max(b[2], v[2]), Math.max(b[3], v[3])]; };
    add(false);
    if (!Number.isFinite(b[0])) add(true);
    const o = drawn.origin(s);
    return [b[0] - o[0], b[1] - o[1], b[2] - o[0], b[3] - o[1]];
  }

  // px: world units per screen pixel at the current zoom.
  let hatchLines = 0, bars = 0; // drawn in this picture; past a limit hatches become a tint
  function paint(g, s, px, vis) {
    const o = drawn.origin(s);
    const out = (b) => b[0] - o[0] > vis[2] || b[2] - o[0] < vis[0] || b[1] - o[1] > vis[3] || b[3] - o[1] < vis[1];
    g.lineJoin = g.lineCap = 'round';
    // Neighbours drawn with the same pen share a stroke: a file with a hundred
    // thousand layers would otherwise hold the page for ten seconds. Only a few
    // at a time: one path that crosses itself everywhere is far slower still.
    let run = null, own = false, joined = 0, color = '', width = 0;
    const flush = () => { if (run) { g.strokeStyle = color; g.lineWidth = width; g.stroke(run); run = null; } };
    for (const pass of ['fill', 'line']) for (const b of s.batches) {
      if (b.fill !== (pass === 'fill') || hidden.has(b.layer) || out(b.box)) continue;
      const p = drawn.path(b, o, px, vis);
      load += b.ops.length;
      if (b.fill) { g.fillStyle = ink(b.color); g.globalAlpha = 0.85; g.fill(p, 'evenodd'); g.globalAlpha = 1; continue; }
      const c = ink(b.color), w = b.width === -1 ? px * 4 : Math.max(b.width, px * b.lw * 1.1);
      const period = b.dash ? b.dash.reduce((a, c) => a + c, 0) : 0;
      // Dashes finer than a few pixels are a grey line and a slow one.
      const dashed = period > px * 5;
      if (dashed) {
        flush();
        g.strokeStyle = c; g.lineWidth = w; g.lineCap = 'butt';
        g.setLineDash(b.dash); g.stroke(p); g.setLineDash([]);
        g.lineCap = 'round';
      } else if (run && joined < 40 && c === color && w === width) {
        joined++;
        if (!own) { const q = new Path2D(); q.addPath(run); run = q; own = true; } // the first is kept for the next picture
        run.addPath(p);
      } else { flush(); run = p; own = false; joined = 0; color = c; width = w; }
    }
    flush();
    for (const h of s.hatches) if (!hidden.has(h.layer) && !out(h.box)) pattern(g, h, o, px, vis);
    for (const t of s.texts) if (!hidden.has(t.layer)) write(g, t, o, px, vis);
  }

  function pattern(g, h, o, px, vis) {
    const p = drawn.path(h, o), m = h.m;
    g.save();
    g.clip(p, 'evenodd');
    const k = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
    const gap = Math.min(Infinity, ...h.lines.map((l) => Math.abs(l.dy * Math.cos(l.a) - l.dx * Math.sin(l.a)) * k).filter((v) => v > 0));
    if (!h.lines.length || gap < px * 3 || hatchLines > 60000) { g.fillStyle = ink(h.color); g.globalAlpha = 0.25; g.fill(p, 'evenodd'); g.restore(); return; }
    // Only the part of the hatch on screen, in the hatch's own coordinates.
    const box = [Math.max(h.box[0] - o[0], vis[0]), Math.max(h.box[1] - o[1], vis[1]), Math.min(h.box[2] - o[0], vis[2]), Math.min(h.box[3] - o[1], vis[3])];
    const det = m[0] * m[3] - m[1] * m[2];
    if (!det || box[0] >= box[2] || box[1] >= box[3]) { g.restore(); return; }
    const inv = (x, y) => { x += o[0] - m[4]; y += o[1] - m[5]; return [(m[3] * x - m[2] * y) / det, (m[0] * y - m[1] * x) / det]; };
    const corners = [inv(box[0], box[1]), inv(box[2], box[1]), inv(box[0], box[3]), inv(box[2], box[3])];
    g.strokeStyle = ink(h.color);
    g.lineWidth = px * 0.9;
    g.lineCap = 'butt';
    const at = (x, y) => [m[0] * x + m[2] * y + m[4] - o[0], m[1] * x + m[3] * y + m[5] - o[1]];
    let budget = 3000;
    hatchLines += 3000;
    for (const l of h.lines) {
      const c = Math.cos(l.a), s = Math.sin(l.a);
      const step = l.dy * c - l.dx * s, shift = l.dx * c + l.dy * s; // across and along the lines
      if (!step) continue;
      let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
      for (const [x, y] of corners) { const u = (x - l.x) * c + (y - l.y) * s, v = (y - l.y) * c - (x - l.x) * s; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
      const n0 = Math.ceil(Math.min(v0 / step, v1 / step)), n1 = Math.floor(Math.max(v0 / step, v1 / step));
      const { dash, lead } = hatchDash(l.dash, px / k), P = dash.reduce((a, b) => a + b, 0);
      const dashed = dash.length > 0 && P * k > px * 4;
      if (dashed) g.setLineDash(dash.map((d) => d * k));
      g.beginPath();
      for (let n = n0; n <= n1 && budget > 0; n++, budget--) {
        let a = u0;
        if (dashed) { const at0 = n * shift + lead; a = at0 + Math.floor((u0 - at0) / P) * P; }
        const e = (u) => at(l.x + u * c - n * step * s, l.y + u * s + n * step * c);
        g.moveTo(...e(a)); g.lineTo(...e(u1));
      }
      g.stroke();
      if (dashed) g.setLineDash([]);
    }
    hatchLines -= budget;
    load += (3000 - budget) * 5;
    g.restore();
  }

  const FONT = 100; // px the glyphs are laid out at; the transform does the size
  const CAP = 0.72; // capital height of the page's font, which DXF heights mean
  const font = `${FONT}px Inter, system-ui, sans-serif`;
  function write(g, t, o, px, vis) {
    const h = Math.hypot(...t.v);
    if (h < px * 1.5) return;
    const x = t.x - o[0], y = t.y - o[1];
    if (h < px * 4) { // too small to read: a grey bar says that text is there
      if (++bars > 20000) return;
      load += 10;
      const wide = Math.min(Math.max(...t.lines.slice(0, 20).map((l) => l.length)) * 0.75, t.wrap || Infinity), n = Math.min(20, t.lines.length);
      if (Math.abs(x - (vis[0] + vis[2]) / 2) > (vis[2] - vis[0]) / 2 + wide * h || Math.abs(y - (vis[1] + vis[3]) / 2) > (vis[3] - vis[1]) / 2 + (wide + n * t.gap) * h) return;
      g.save();
      g.transform(...t.u, ...t.v, x, y);
      g.fillStyle = ink(t.color);
      g.globalAlpha = 0.35;
      for (let i = 0; i < n; i++) g.fillRect([0, -wide / 2, -wide][t.ha], [0.1, 0.1, -0.35, -0.8][t.va] + (t.va === 1 ? n - 1 - i : -i) * t.gap, Math.min(wide, t.lines[i].length * 0.75), 0.6);
      g.restore();
      return;
    }
    g.font = font;
    if (!t.laid) layOut(g, t);
    load += 30;
    const reach = (t.wide / FONT / CAP + t.laid.length * t.gap + 2) * Math.max(h, Math.hypot(...t.u));
    if (x + reach < vis[0] || x - reach > vis[2] || y + reach < vis[1] || y - reach > vis[3]) return;
    const s = 1 / (FONT * CAP);
    g.save();
    g.transform(t.u[0] * s * t.squash, t.u[1] * s * t.squash, -t.v[0] * s, -t.v[1] * s, x, y);
    g.fillStyle = ink(t.color);
    g.textAlign = ['left', 'center', 'right'][t.ha];
    g.textBaseline = 'alphabetic';
    const cap = FONT * CAP, step = t.gap * cap, tall = (t.laid.length - 1) * step;
    const y0 = [0, -tall - cap * 0.2, cap / 2 - tall / 2, cap][t.va];
    t.laid.forEach((l, i) => g.fillText(l, 0, y0 + i * step));
    g.restore();
  }
  function layOut(g, t) {
    const w = (s) => g.measureText(s).width;
    const max = t.wrap * FONT * CAP;
    t.laid = [];
    for (const line of t.lines) {
      if (!max || w(line) <= max * 1.02) { t.laid.push(line); continue; }
      let cur = '';
      for (const word of line.split(/(?<=\s)/)) { if (cur && w(cur + word.trimEnd()) > max * 1.02) { t.laid.push(cur.trimEnd()); cur = word; } else cur += word; }
      t.laid.push(cur);
    }
    t.wide = t.laid.reduce((a, l) => Math.max(a, w(l)), 1);
    t.squash = t.fit ? (t.fit * FONT * CAP) / t.wide : 1;
  }

  // A survey or a floor plan of a whole site takes longer than a frame to paint.
  // While such a drawing moves, the last picture of it is moved instead, and it is
  // painted again as soon as the fingers stop.
  // The browser does the painting later, elsewhere, so it can't be timed here:
  // the numbers handed to it stand for the work.
  const SLOW = 120000, PAUSE = 130; // numbers drawn; ms
  let load = 0;
  const kept = { canvas: null, view: null, slow: false, dirty: true, settle: false, timer: 0 };
  const redraw = () => { kept.dirty = true; pz.render(); };
  function draw(g, v) {
    const was = kept.view;
    const same = was && was.scale === v.scale && was.tx === v.tx && was.ty === v.ty && was.width === v.width && was.height === v.height;
    if (!kept.dirty && kept.slow && (same || !kept.settle)) {
      g.save();
      g.setTransform(1, 0, 0, 1, 0, 0);
      const k = v.scale / was.scale;
      g.drawImage(kept.canvas, (v.tx - was.tx * k) * v.dpr, (v.ty - was.ty * k) * v.dpr, kept.canvas.width * k, kept.canvas.height * k);
      g.restore();
      if (!same) { clearTimeout(kept.timer); kept.timer = setTimeout(() => { kept.settle = true; pz.render(); }, PAUSE); }
    } else {
      picture(g, v);
      kept.slow = load > SLOW;
      kept.dirty = kept.settle = false;
      if (kept.slow) {
        const c = kept.canvas || (kept.canvas = document.createElement('canvas')), from = pz.canvas;
        c.width = from.width; c.height = from.height;
        c.getContext('2d').drawImage(from, 0, 0);
        kept.view = { scale: v.scale, tx: v.tx, ty: v.ty, width: v.width, height: v.height };
      }
    }
    overlay(g, v);
  }
  function picture(g, v) {
    const s = space(), px = 1 / v.scale;
    hatchLines = bars = load = 0;
    for (const w of s.views) { // model space through a window in the sheet
      g.strokeStyle = ink(-1); g.globalAlpha = 0.25; g.lineWidth = px;
      g.strokeRect(w.cx - w.w / 2 - drawn.origin(s)[0], w.cy - w.h / 2 - drawn.origin(s)[1], w.w, w.h);
      g.globalAlpha = 1;
      if (!w.top) continue;
      const model = spaces[0], k = w.h / w.vh, o = drawn.origin(s), mo = drawn.origin(model);
      g.save();
      g.beginPath(); g.rect(w.cx - w.w / 2 - o[0], w.cy - w.h / 2 - o[1], w.w, w.h); g.clip();
      g.translate(w.cx - o[0], w.cy - o[1]);
      g.scale(k, k);
      g.rotate(w.twist);
      g.translate(-w.vx + mo[0], -w.vy + mo[1]);
      const r = Math.hypot(w.w, w.h) / k / 2, x = w.vx - mo[0], y = w.vy - mo[1];
      paint(g, model, px / k, [x - r, y - r, x + r, y + r]);
      g.restore();
    }
    paint(g, s, px, v.visible);
  }

  // Measurements, in screen space.
  function overlay(g, v) {
    if (!st.picks.length) return;
    g.save();
    g.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
    const o = drawn.origin(space());
    const s = st.picks.map((p) => v.toScreen(p.x - o[0], p.y - o[1]));
    g.lineCap = 'round';
    st.picks.forEach((p, i) => { if (p.r) { g.beginPath(); g.arc(s[i][0], s[i][1], p.r * v.scale, -p.a0 - p.sweep, -p.a0); g.lineWidth = 3; g.strokeStyle = theme.accent; g.stroke(); } });
    if (s.length === 2) for (const [w, c] of [[5, theme.surface], [2, theme.accent]]) { g.beginPath(); g.moveTo(...s[0]); g.lineTo(...s[1]); g.lineWidth = w; g.strokeStyle = c; g.stroke(); }
    s.forEach((q, i) => { g.beginPath(); g.arc(q[0], q[1], 5, 0, 7); g.fillStyle = st.picks[i].k === 'free' ? theme.surface : theme.accent; g.fill(); g.lineWidth = 2; g.strokeStyle = st.picks[i].k === 'free' ? theme.accent : theme.surface; g.stroke(); });
    const text = s.length === 2 ? len(dist()) : st.picks[0].r ? round(st.picks[0]) : '';
    if (text) {
      g.font = '600 13px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      const w = g.measureText(text).width + 14;
      const x = Math.max(w / 2 + 4, Math.min(v.width - w / 2 - 4, s.length === 2 ? (s[0][0] + s[1][0]) / 2 : s[0][0])), y = Math.max(15, (s.length === 2 ? (s[0][1] + s[1][1]) / 2 : s[0][1]) - 20);
      g.beginPath(); g.roundRect(x - w / 2, y - 11, w, 22, 6); g.fillStyle = theme.surface; g.fill(); g.lineWidth = 1; g.strokeStyle = theme.accent; g.stroke();
      g.fillStyle = theme.text; g.fillText(text, x, y + 0.5);
    }
    g.restore();
  }
  // A whole circle is a diameter; a fillet is a radius.
  const whole = (p) => p.sweep > 2 * Math.PI - 1e-6;
  const round = (p) => (whole(p) ? `Ø ${len(p.r * 2)}` : `R ${len(p.r)}`);
  const at = (p) => `(${[p.x, p.y].map((v) => (st.other ? len(v).replace(/ \S+$/, '') : trim(v))).join(', ')})`;
  const dist = () => Math.hypot(st.picks[1].x - st.picks[0].x, st.picks[1].y - st.picks[0].y);

  const pz = new PanZoom(view, { draw, bounds: bounds(space()), background: theme.bg, onTap: (w, p) => tap(w, p) });
  pz.canvas.setAttribute('aria-label', 'Drawing');

  // ---- measuring -------------------------------------------------------------
  function tap(w) {
    if (st.panel !== 'measure') return;
    if (st.picks.length >= 2) st.picks = [];
    st.picks.push(nearest(w[0], w[1], TAP / pz.scale));
    measureText();
    pz.render();
  }
  const turn = (a) => { a %= 2 * Math.PI; return a < 0 ? a + 2 * Math.PI : a; };
  function nearest(wx, wy, tol) {
    const s = space(), o = drawn.origin(s), x = wx + o[0], y = wy + o[1], { at, meta, layers } = s.snaps;
    const off = layers.map((l) => hidden.has(l));
    let best = null;
    for (let i = 0; i < meta.length / 2; i++) {
      if (off[meta[i * 2 + 1]]) continue;
      const px = at[i * SNAP], py = at[i * SNAP + 1], r = at[i * SNAP + 2], kind = meta[i * 2];
      let d = Math.hypot(px - x, py - y);
      // The rim stands for the centre, where there is a rim: the rest of a fillet's
      // circle runs through empty space, or along some other line.
      if (kind === 2 && r && Math.abs(d - r) <= tol && turn(Math.atan2(y - py, x - px) - at[i * SNAP + 3]) <= at[i * SNAP + 4]) d = Math.min(d, Math.abs(d - r) + tol * 0.25);
      else if (kind === 1) d += tol * 0.2; // prefer an end to a middle
      // Of circles around one centre, the smallest is the one tapped.
      if (d <= tol && (!best || d < best.d || (d === best.d && r && r < best.r))) best = { d, x: px, y: py, r: kind === 2 ? r : 0, a0: at[i * SNAP + 3], sweep: at[i * SNAP + 4], k: ['end', 'mid', 'centre'][kind] };
    }
    if (best) return best;
    // Then any point on a line.
    for (const b of s.batches) {
      if (b.fill || hidden.has(b.layer) || x < b.box[0] - tol || x > b.box[2] + tol || y < b.box[1] - tol || y > b.box[3] + tol) continue;
      const q = b.ops;
      let cx = 0, cy = 0;
      for (let i = 0; i < q.length;) {
        if (q[i] === 1) {
          const dx = q[i + 1] - cx, dy = q[i + 2] - cy, l2 = dx * dx + dy * dy, t = l2 ? Math.max(0, Math.min(1, ((x - cx) * dx + (y - cy) * dy) / l2)) : 0;
          const d = Math.hypot(cx + dx * t - x, cy + dy * t - y);
          if (d <= tol && (!best || d < best.d)) best = { d, x: cx + dx * t, y: cy + dy * t, r: 0, k: 'line' };
        }
        if (q[i] === 2) { const [ex, ey, rx, ry, rot, , a1] = q.subarray(i + 1, i + 8), u = rx * Math.cos(a1), v = ry * Math.sin(a1); cx = ex + u * Math.cos(rot) - v * Math.sin(rot); cy = ey + u * Math.sin(rot) + v * Math.cos(rot); i += 9; } else if (q[i] === 3) i++; else { cx = q[i + 1]; cy = q[i + 2]; i += 3; }
      }
    }
    return best || { x, y, r: 0, k: 'free' };
  }
  function measureText() {
    panel.replaceChildren();
    const row = el('div', 's3-row'), facts = el('div', 's3-facts s3-num s3-grow');
    const add = (k, v, big) => { const f = el('span'); f.append(el('span', 's3-dim', k ? k + ' ' : ''), el('b', big ? 's3-big' : '', v)); facts.append(f); };
    const [a, b] = st.picks;
    if (!a) facts.append(el('span', 's3-dim dx-hint', 'Tap two points. Ends, middles and centres snap; tap a circle or an arc for its size.'));
    else if (!b) {
      if (a.r) add('', round(a), true);
      add({ end: 'End', mid: 'Middle', centre: 'Centre', line: 'On line', free: 'Point' }[a.k], at(a));
      facts.append(el('span', 's3-dim', 'Tap the second point'));
    } else {
      const an = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
      add('', len(dist()), true);
      add('ΔX', len(b.x - a.x)); add('ΔY', len(b.y - a.y)); add('Angle', `${trim(an, 2)}°`);
      if (a.r) add('A', round(a)); if (b.r) add('B', round(b));
    }
    row.append(facts);
    if (unit()) row.append(tool(st.other ? other : unit(), `Switch between ${unit()} and ${other}`, () => { st.other = !st.other; measureText(); pz.render(); }));
    if (a) row.append(tool('Clear', 'Clear the measurement', () => { st.picks = []; measureText(); pz.render(); }));
    panel.append(row);
  }

  // ---- panels ----------------------------------------------------------------
  function tool(label, title, onClick, pressed) {
    const b = el('button', 'fb-tool', label);
    b.title = title; b.setAttribute('aria-label', title);
    if (pressed !== undefined) b.setAttribute('aria-pressed', String(pressed));
    b.addEventListener('click', () => onClick(b));
    return b;
  }
  // The layers go beside the drawing where there is room, also after a turn.
  function side() { main.classList.toggle('s3-side', st.panel === 'layers' && root.clientWidth > 640); }
  const sideRo = new ResizeObserver(side);
  sideRo.observe(root);
  function open(name) {
    st.panel = st.panel === name ? null : name;
    if (st.panel !== 'measure') st.picks = [];
    panel.className = 's3-panel' + (st.panel === 'layers' ? ' s3-parts' : '');
    panel.replaceChildren();
    panel.hidden = !st.panel;
    side();
    view.classList.toggle('s3-picking', st.panel === 'measure');
    if (st.panel === 'layers') layerList();
    if (st.panel === 'measure') measureText();
    if (st.panel === 'sheets') {
      const row = el('div', 's3-row');
      spaces.forEach((s, i) => row.append(tool(s.name, `Show ${s.name}`, () => { show(i); open('sheets'); }, i === st.space)));
      panel.append(row);
    }
    press();
    pz.render();
  }
  function show(i) { st.space = i; kept.dirty = true; st.picks = []; sheets && (sheets.lastChild.textContent = sheetLabel()); pz.setBounds(bounds(space())); summary(); }
  function relayer() {
    kept.dirty = true;
    pz.b = bounds(space()); // keep the view, but let Fit frame what is left
    const n = doc.layers.filter((l) => hidden.has(l.name)).length;
    layersButton.lastChild.textContent = n ? `Layers (${n} off)` : 'Layers';
    if (pz.fitted) pz.fit(); else pz.render();
  }
  const ROWS = 1000; // a phone lays out no more without a pause
  function layerList() {
    const head = el('div', 's3-parts-head'), list = el('div', 's3-list');
    head.append(el('b', 's3-spacer', `${doc.layers.length} ${doc.layers.length === 1 ? 'layer' : 'layers'}`), tool('Show all', 'Show every layer', () => { hidden.clear(); rows(); relayer(); }));
    const all = doc.layers.slice(0, ROWS).map((l) => {
      const r = el('div', 's3-part'), name = el('button', 's3-name'), sw = el('span', 's3-swatch'), only = el('button', 's3-mini', 'Only'), eye = el('button', 's3-mini');
      const flip = () => { if (hidden.has(l.name)) hidden.delete(l.name); else hidden.add(l.name); rows(); relayer(); };
      name.append(sw, el('span', '', l.name));
      name.addEventListener('click', flip); eye.addEventListener('click', flip);
      only.title = `Show only ${l.name}`; only.setAttribute('aria-label', only.title);
      only.addEventListener('click', () => { doc.layers.forEach((x) => hidden.add(x.name)); hidden.delete(l.name); rows(); relayer(); });
      r.append(name, el('span', 'dx-count', String(l.count)), only, eye);
      list.append(r);
      return () => { const on = !hidden.has(l.name); r.classList.toggle('off', !on); eye.textContent = on ? 'Hide' : 'Show'; eye.setAttribute('aria-label', `${on ? 'Hide' : 'Show'} ${l.name}`); sw.style.background = ink(l.color); };
    });
    const rows = () => all.forEach((f) => f());
    rows();
    if (doc.layers.length > ROWS) list.append(el('div', 's3-row s3-dim dx-more', `and ${(doc.layers.length - ROWS).toLocaleString('en')} more`));
    panel.append(head, list);
  }

  ctx.button({ label: 'Fit', title: 'Fit the drawing to the screen', onClick: () => pz.fit() });
  const measure = ctx.button({ label: 'Measure', title: 'Measure between two points', pressed: false, onClick: () => open('measure') });
  const layersButton = ctx.button({ label: 'Layers', title: 'Layers: hide, show, isolate', pressed: false, onClick: () => open('layers') });
  const sheets = spaces.length > 1 ? ctx.button({ label: sheetLabel(), title: 'Model space and sheets', pressed: false, onClick: () => open('sheets') }) : null;
  const press = () => { for (const [b, n] of [[measure, 'measure'], [layersButton, 'layers'], [sheets, 'sheets']]) if (b) b.setAttribute('aria-pressed', String(st.panel === n)); };

  function summary() {
    const b = bounds(space()), out = [`${sheetLabel()}: ${len(b[2] - b[0])} × ${len(b[3] - b[1])}`];
    if (!space().paper && !doc.unit) out[0] += ' (the file does not say its unit)';
    const lost = Object.entries(doc.missing);
    if (lost.length) out.push(`not shown: ${lost.slice(0, 6).map(([k, n]) => { k = k.length > 32 ? k.slice(0, 31) + '…' : k; return n > 1 ? `${n} × ${k}` : k; }).join(', ')}${lost.length > 6 ? '…' : ''}`);
    if (space().views.some((v) => !v.top)) out.push('3D views on this sheet are left blank');
    if (doc.cut) out.push('the file is cut off: the rest of the drawing is missing');
    if (doc.truncated) out.push('only the first part of this very large drawing is shown');
    ctx.status(out.join(' · '));
  }

  const themes = new MutationObserver(() => { readTheme(); pz.background = theme.bg; if (st.panel === 'layers') { open('layers'); open('layers'); } redraw(); });
  themes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  // Text drawn before the web font arrived was laid out with another one.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { for (const s of spaces) for (const t of s.texts) t.laid = null; redraw(); });

  if (ctx.state) {
    const s = ctx.state;
    const known = new Set(doc.layers.map((l) => l.name));
    for (const l of s.shown) hidden.delete(l);
    for (const l of s.hidden) if (known.has(l)) hidden.add(l);
    const i = spaces.findIndex((x) => x.name === s.space);
    st.space = i >= 0 ? i : st.space;
    if (sheets) sheets.lastChild.textContent = sheetLabel();
    st.other = !!s.other;
    pz.setBounds(bounds(space()));
    const o = drawn.origin(space());
    if (s.view) pz.restore({ ...s.view, x: s.view.x - o[0], y: s.view.y - o[1] });
    if (s.panel) open(s.panel);
  }
  relayer();
  summary();

  return {
    pz, doc,
    dispose() { clearTimeout(kept.timer); themes.disconnect(); sideRo.disconnect(); pz.dispose(); root.remove(); },
    state() {
      const v = pz.state(), o = drawn.origin(space());
      return {
        view: v && { ...v, x: v.x + o[0], y: v.y + o[1] }, space: space().name, other: st.other, panel: st.panel,
        hidden: [...hidden], shown: doc.layers.filter((l) => !hidden.has(l.name)).map((l) => l.name),
      };
    },
    snapshot: () => { kept.dirty = true; return pz.snapshot(); },
    context() {
      const out = [`DXF drawing, ${sheetLabel()}`], o = drawn.origin(space()), v = pz.view().visible;
      if (!pz.fitted) out.push(`showing X ${trim(v[0] + o[0])} to ${trim(v[2] + o[0])}, Y ${trim(v[1] + o[1])} to ${trim(v[3] + o[1])}${unit() ? ' ' + unit() : ''}`);
      const off = doc.layers.filter((l) => hidden.has(l.name)).map((l) => l.name), on = doc.layers.filter((l) => !hidden.has(l.name)).map((l) => l.name);
      if (off.length) out.push(on.length < off.length ? `only layers ${on.join(', ') || 'none'}` : `layers off: ${off.slice(0, 12).join(', ')}`);
      st.picks.forEach((p, i) => out.push(`${'AB'[i]}: ${p.r ? `${whole(p) ? 'circle' : 'arc'} ${round(p)} centred at` : p.k} ${at(p)}`));
      if (st.picks.length === 2) out.push(`A to B ${len(dist())}`);
      return out.join('; ');
    },
  };
}

const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };

// Canvas paths, built when a batch first comes on screen. Coordinates are taken
// relative to the middle of the space: canvases work in 32-bit floats, and a
// site plan in national coordinates would shake.
class Path {
  constructor(spaces) {
    this.origins = new Map();
    for (const s of spaces) {
      const b = Object.values(s.bounds);
      const mid = (i) => { let lo = Infinity, hi = -Infinity; for (const v of b) { lo = Math.min(lo, v[i]); hi = Math.max(hi, v[i + 2]); } return Number.isFinite(lo + hi) ? (lo + hi) / 2 : 0; };
      this.origins.set(s, [mid(0), mid(1)]);
    }
  }
  origin(s) { return this.origins.get(s); }
  // Long runs (contour lines, imported scans) get a path for the view: only what
  // is in it, and no two points on one pixel. Stroking millions of points that
  // fall on a few hundred pixels can take the browser down.
  thin(b, [ox, oy], px, vis) {
    const p = new Path2D(), q = b.ops, near = px * 0.6, m = px * 4 + (b.width > 0 ? b.width : 0);
    const x0 = vis[0] - m, y0 = vis[1] - m, x1 = vis[2] + m, y1 = vis[3] + m;
    let ax = 0, ay = 0, sx = 0, sy = 0; // where the pen is in the file; the start of the run
    let lx = NaN, ly = NaN;             // and on the path, NaN when lifted
    const line = (x, y, last) => {
      if (!b.fill && ((ax < x0 && x < x0) || (ax > x1 && x > x1) || (ay < y0 && y < y0) || (ay > y1 && y > y1))) lx = NaN;
      else {
        if (lx !== lx) { p.moveTo(ax, ay); lx = ax; ly = ay; }
        if (last || Math.abs(x - lx) > near || Math.abs(y - ly) > near) { p.lineTo(x, y); lx = x; ly = y; }
      }
      ax = x; ay = y;
    };
    for (let i = 0; i < q.length;) {
      const o = q[i];
      if (o === 0) { ax = sx = q[i + 1] - ox; ay = sy = q[i + 2] - oy; if (b.fill) { p.moveTo(ax, ay); lx = ax; ly = ay; } else lx = NaN; i += 3; } else if (o === 1) { line(q[i + 1] - ox, q[i + 2] - oy, q[i + 3] !== 1); i += 3; } else if (o === 2) {
        const cx = q[i + 1] - ox, cy = q[i + 2] - oy, rx = q[i + 3], ry = q[i + 4], R = Math.max(rx, ry), c = Math.cos(q[i + 5]), s = Math.sin(q[i + 5]);
        const ex = cx + rx * Math.cos(q[i + 7]) * c - ry * Math.sin(q[i + 7]) * s, ey = cy + rx * Math.cos(q[i + 7]) * s + ry * Math.sin(q[i + 7]) * c;
        if (!b.fill && (cx + R < x0 || cx - R > x1 || cy + R < y0 || cy - R > y1)) lx = NaN;
        else { if (lx !== lx) p.moveTo(ax, ay); p.ellipse(cx, cy, rx, ry, q[i + 5], q[i + 6], q[i + 7], q[i + 8] === 1); lx = ex; ly = ey; }
        ax = ex; ay = ey; i += 9;
      } else { if (b.fill) { p.closePath(); ax = sx; ay = sy; } else line(sx, sy, true); i++; }
    }
    return p;
  }
  path(b, [ox, oy], px, vis) {
    if (b.path) return b.path;
    if (b.ops.length > 20000 && px) return this.thin(b, [ox, oy], px, vis);
    const p = new Path2D(), q = b.ops;
    for (let i = 0; i < q.length;) {
      const o = q[i];
      if (o === 0) { p.moveTo(q[i + 1] - ox, q[i + 2] - oy); i += 3; } else if (o === 1) { p.lineTo(q[i + 1] - ox, q[i + 2] - oy); i += 3; } else if (o === 2) { p.ellipse(q[i + 1] - ox, q[i + 2] - oy, q[i + 3], q[i + 4], q[i + 5], q[i + 6], q[i + 7], q[i + 8] === 1); i += 9; } else { p.closePath(); i++; }
    }
    return (b.path = p);
  }
}

function parse(body, ctx, bytes) {
  const busy = el('div', 's3-busy');
  busy.append(el('span', 'loading-spinner'), el('span', '', 'Reading the drawing…'));
  body.append(busy);
  const worker = new Worker(new URL('dxf-worker.js', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    const stop = () => reject(new DOMException('closed', 'AbortError'));
    if (ctx.signal.aborted) { stop(); return; }
    ctx.signal.addEventListener('abort', stop, { once: true });
    worker.onerror = (e) => { e.preventDefault(); reject(new Error('The drawing reader could not start.')); };
    worker.onmessage = (e) => { if (e.data.result) resolve(e.data.result); else reject(new Error(e.data.error)); };
    const copy = bytes.slice(0);
    worker.postMessage({ bytes: copy }, [copy]);
  }).finally(() => { worker.terminate(); busy.remove(); });
}
