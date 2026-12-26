// What a rule check (DRC) found, over the chip layout: a list of the rules that
// were broken, the places marked in the picture, and one error at a time with
// what was measured. The report is KLayout's .lyrdb (lyrdb-parse.js).
import { el, search } from './chip-panel.js';
import { RING, placeCells, pairGap } from './lyrdb-parse.js';

const LAYOUT = /\.(gds|gdsii|gds2|oas|oasis)$/i;
const stemOf = (n) => n.replace(/\.[^.]*$/, '').toLowerCase();
const baseOf = (p) => p.split(/[\\/]/).pop();

// The layout a report is about, out of the files next to it: the one it names,
// else the one whose name is in the report's ("chip.gds" for "chip_drc.lyrdb"),
// else the only one there. '' when that leaves a doubt.
export function pickLayout(list, report, original = '') {
  const all = list.map((f) => f.name).filter((n) => LAYOUT.test(n));
  const named = baseOf(original).toLowerCase();
  const exact = named && all.find((n) => n.toLowerCase() === named);
  if (exact) return exact;
  const words = (s) => `_${s.replace(/[^a-z0-9]+/g, '_')}_`;
  const mine = words(stemOf(report));
  const near = all.filter((n) => mine.includes(words(stemOf(n)))).sort((a, b) => b.length - a.length);
  if (near.length) return near[0];
  return new Set(all.map(stemOf)).size === 1 ? all[0] : '';
}
// The reports about a layout, newest first.
export function pickReports(list, layout) {
  return list.filter((f) => /\.lyrdb$/i.test(f.name) && stemOf(pickLayout(list, f.name) || '.') === stemOf(layout)).sort((a, b) => (b.mtime || 0) - (a.mtime || 0)).map((f) => f.name);
}

const LIST = 200; // rows at a time
const many = (n, one, more = one + 's') => `${n.toLocaleString('en-US')} ${n === 1 ? one : more}`;

// env: { ctx, fr, pz, um, num, reports: [name], load(name) -> report (throws),
//        show(i), changed(), layoutName }
export function createErrors(env) {
  const { ctx, fr, pz, um, num } = env;
  let rep = null, name = '', failed = '', loading = null;
  let rule = -1, marks = true, filter = '', limit = LIST;
  let pts = null, boxes = null, placed = null, away = 0; // the report in the shown cell's grid
  let rootName = '', byRule = [];

  const button = ctx.button({ label: 'Errors', icon: 'alert', title: 'Rule-check errors', pressed: false, onClick: () => panel.toggle() });
  const panel = fr.panel('errors', { title: 'Errors', button, onOpen: () => { if (!rep && !loading && !failed) load(env.reports[0]); fill(); } });
  const bMarks = el('button', 'chip-small', 'Marks');
  bMarks.title = 'Mark the errors in the picture';
  bMarks.onclick = () => { marks = !marks; fill(); pz.render(); };
  panel.head.insertBefore(bMarks, panel.head.lastChild);

  function load(n) {
    name = n; rep = null; failed = ''; rule = -1;
    const p = loading = env.load(n).then((r) => { if (loading === p) use(r, n); }, (e) => { if (loading === p) { loading = null; failed = e.message; } }).then(() => { fill(); env.changed(); });
    return p;
  }
  function use(r, n) {
    rep = r; name = n; loading = null; failed = '';
    byRule = rep.cats.map(() => []);
    for (let i = 0; i < rep.kept; i++) byRule[rep.cat[i]].push(i);
    place(rootName);
  }

  // Every shape in the grid of the cell on screen. An error inside a cell that
  // is used many times is reported once, with one of the places.
  function place(root) {
    rootName = root;
    if (!rep) return;
    placed = placeCells(rep, root);
    pts = new Float64Array(rep.pts.length); boxes = new Float64Array(rep.kept * 4).fill(NaN);
    away = 0;
    for (let i = 0; i < rep.kept; i++) {
      const m = placed[rep.cell[i]], [from, to] = span(i);
      if (!m) { away++; continue; }
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let k = from; k < to; k++) {
        const a = rep.pts[k * 2], b = rep.pts[k * 2 + 1], x = (m[0] * a + m[2] * b + m[4]) / um, y = (m[1] * a + m[3] * b + m[5]) / um;
        pts[k * 2] = x; pts[k * 2 + 1] = y;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      if (x0 <= x1) { boxes[i * 4] = x0; boxes[i * 4 + 1] = y0; boxes[i * 4 + 2] = x1; boxes[i * 4 + 3] = y1; }
    }
  }
  const ringEnd = (r) => (r > 0 ? rep.ends[r - 1] : 0);
  const ringsOf = (i) => [i ? rep.rings[i - 1] : 0, rep.rings[i]];
  const span = (i) => { const [a, b] = ringsOf(i); return [ringEnd(a), ringEnd(b)]; };
  const hasPlace = (i) => boxes[i * 4] === boxes[i * 4]; // not NaN
  const boxOf = (i) => (hasPlace(i) ? Array.from(boxes.subarray(i * 4, i * 4 + 4)) : null);
  // Everything the report marks, for a page without a layout.
  function extent() {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; rep && i < rep.kept; i++) if (hasPlace(i)) { const k = i * 4; b[0] = Math.min(b[0], boxes[k]); b[1] = Math.min(b[1], boxes[k + 1]); b[2] = Math.max(b[2], boxes[k + 2]); b[3] = Math.max(b[3], boxes[k + 3]); }
    if (!(b[0] <= b[2])) return null;
    const pad = Math.max(b[2] - b[0], b[3] - b[1], 100) * 0.05;
    return [Math.floor(b[0] - pad), Math.floor(b[1] - pad), Math.ceil(b[2] + pad), Math.ceil(b[3] + pad)];
  }

  // ---- drawing ----
  const shown = () => (rep && marks ? rule >= 0 ? byRule[rule] : null : []); // null: all of them
  function each(f) { const l = shown(); if (l) for (const i of l) f(i); else for (let i = 0; i < rep.kept; i++) f(i); }
  function trace(g, v, i) {
    const [a, b] = ringsOf(i);
    for (let r = a; r < b; r++) {
      const k = rep.kinds[r], from = ringEnd(r), to = ringEnd(r + 1);
      const at = (q) => v.toScreen(pts[q * 2], pts[q * 2 + 1]);
      if (k === RING.point) { const [x, y] = at(from); g.moveTo(x - 6, y); g.lineTo(x + 6, y); g.moveTo(x, y - 6); g.lineTo(x, y + 6); continue; }
      for (let q = from; q < to; q++) { const [x, y] = at(q); if (q === from || (k === RING.pair && q === from + 2)) g.moveTo(x, y); else g.lineTo(x, y); }
      if (k === RING.polygon || k === RING.hole) g.closePath();
    }
  }
  function draw(g, v, selected, { bg, mark, ink }) {
    if (!rep) return;
    const taken = new Set(), w = v.visible, big = [], dots = [];
    each((i) => {
      if (i === selected || !hasPlace(i)) return;
      const k = i * 4;
      if (boxes[k] > w[2] || boxes[k + 2] < w[0] || boxes[k + 1] > w[3] || boxes[k + 3] < w[1]) return;
      if (Math.max(boxes[k + 2] - boxes[k], boxes[k + 3] - boxes[k + 1]) * v.scale >= 9 && big.length < 4000) { big.push(i); return; }
      // Too small to see its shape: a dot, one for all that fall on it.
      const [x, y] = v.toScreen((boxes[k] + boxes[k + 2]) / 2, (boxes[k + 1] + boxes[k + 3]) / 2), cell = Math.round(x / 4) * 8192 + Math.round(y / 4);
      if (taken.has(cell)) return;
      taken.add(cell);
      dots.push(x, y);
    });
    // Few are made easy to see; thousands must leave something of the chip.
    g.fillStyle = mark;
    if (dots.length > 3000) for (let i = 0; i < dots.length; i += 2) g.fillRect(dots[i] - 1, dots[i + 1] - 1, 2, 2);
    else {
      g.beginPath();
      for (let i = 0; i < dots.length; i += 2) { g.moveTo(dots[i] + 3, dots[i + 1]); g.arc(dots[i], dots[i + 1], 3, 0, 7); }
      g.lineWidth = 2.5; g.strokeStyle = bg; g.stroke(); g.fill();
    }
    g.lineJoin = 'round'; g.lineCap = 'round';
    g.beginPath();
    for (const i of big) trace(g, v, i);
    g.fillStyle = mark; g.globalAlpha = 0.16; g.fill('evenodd'); g.globalAlpha = 1;
    g.lineWidth = 4.5; g.strokeStyle = bg; g.stroke();
    g.lineWidth = 2; g.strokeStyle = mark; g.stroke();
    if (selected >= 0 && hasPlace(selected)) {
      const k = selected * 4, [x0, y1] = v.toScreen(boxes[k], boxes[k + 1]), [x1, y0] = v.toScreen(boxes[k + 2], boxes[k + 3]);
      g.beginPath(); trace(g, v, selected);
      g.fillStyle = mark; g.globalAlpha = 0.4; g.fill('evenodd'); g.globalAlpha = 1;
      g.lineWidth = 6; g.strokeStyle = bg; g.stroke();
      g.lineWidth = 3; g.strokeStyle = mark; g.stroke();
      // Four corners around it: found at once, whatever its size and colour.
      const p = 9, L = 9, a = Math.min(x0, x1) - p, b = Math.min(y0, y1) - p, c = Math.max(x0, x1) + p, d = Math.max(y0, y1) + p;
      g.beginPath();
      for (const [x, y, sx, sy] of [[a, b, 1, 1], [c, b, -1, 1], [c, d, -1, -1], [a, d, 1, -1]]) { g.moveTo(x + sx * L, y); g.lineTo(x, y); g.lineTo(x, y + sy * L); }
      g.lineWidth = 5; g.strokeStyle = bg; g.stroke();
      g.lineWidth = 2; g.strokeStyle = ink; g.stroke();
    }
    g.lineCap = 'butt';
  }
  // The marked errors under a finger, smallest first.
  function hit(x, y, tol) {
    const out = [];
    if (rep) each((i) => { const k = i * 4; if (x >= boxes[k] - tol && x <= boxes[k + 2] + tol && y >= boxes[k + 1] - tol && y <= boxes[k + 3] + tol) out.push(i); });
    const size = (i) => boxes[i * 4 + 2] - boxes[i * 4] + boxes[i * 4 + 3] - boxes[i * 4 + 1];
    return out.sort((a, b) => size(a) - size(b)).slice(0, 12);
  }

  // ---- words ----
  // What was measured. In the shown cell's scale, or its own if it isn't there.
  function measure(i) {
    const [a, b] = ringsOf(i);
    if (a === b) return '';
    const own = !hasPlace(i), p = own ? rep.pts : pts, u = own ? 1 : um, xy = Array.from(p.subarray(ringEnd(a) * 2, ringEnd(a + 1) * 2)), k = rep.kinds[a], q = rep.cats[rep.cat[i]], words = `${q.name} ${q.description}`;
    if (k === RING.pair) { const d = pairGap(xy) * u; return d > 1e-9 ? `${num(d)} µm ${/\b(width|narrow(er)?)\b/i.test(words) && !/spac|dist|separat/i.test(words) ? 'wide' : 'apart'}` : 'touching edges'; }
    if (k === RING.edge) return `edge of ${num(Math.hypot(xy[2] - xy[0], xy[3] - xy[1]) * u)} µm`;
    if (k === RING.point) return 'a point';
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let q = 0; q < xy.length; q += 2) { x0 = Math.min(x0, xy[q]); x1 = Math.max(x1, xy[q]); y0 = Math.min(y0, xy[q + 1]); y1 = Math.max(y1, xy[q + 1]); }
    return `${num((x1 - x0) * u)} × ${num((y1 - y0) * u)} µm`;
  }
  const spot = (i) => { const b = boxOf(i); return b ? `${num((b[0] + b[2]) / 2 * um)}, ${num((b[1] + b[3]) / 2 * um)}` : ''; };
  const cellOf = (i) => rep.cells[rep.cell[i]];
  const orderOf = (i) => byRule[rep.cat[i]].indexOf(i);
  function step(i, by) { const l = byRule[rep.cat[i]]; return l[(l.indexOf(i) + by + l.length) % l.length]; }

  // ---- the panel ----
  function fill() {
    if (!panel.isOpen()) return;
    const c = panel.content;
    bMarks.hidden = !rep || !rep.total;
    bMarks.setAttribute('aria-pressed', String(marks));
    const parts = [];
    if (env.reports.length > 1) {
      const s = el('select', 'chip-search');
      s.setAttribute('aria-label', 'Report');
      for (const n of env.reports) { const o = el('option', '', n); o.value = n; o.selected = n === name; s.append(o); }
      s.onchange = () => { load(s.value); fill(); };
      parts.push(s);
    }
    if (loading) parts.push(el('p', 'chip-note', `Reading ${name}…`));
    else if (failed) parts.push(el('p', 'chip-note', `${name} could not be read: ${failed}`));
    else if (rep) parts.push(...(rule >= 0 ? oneRule() : allRules()));
    const focus = document.activeElement === fill.box && document.activeElement;
    c.replaceChildren(...parts);
    if (focus) focus.focus();
  }
  function allRules() {
    const bad = rep.cats.map((q, i) => i).filter((i) => rep.cats[i].n), clean = rep.cats.length - bad.length;
    const out = [];
    if (!bad.length) out.push(el('p', 'chip-note', rep.cats.length ? `No errors: all ${many(rep.cats.length, 'rule')} passed.` : 'This report lists no errors.'));
    if (bad.length > 14 || filter) { if (!fill.box) fill.box = search('Find a rule', (t) => { filter = t.toLowerCase(); fill(); }); out.push(fill.box); }
    for (const i of bad) {
      const q = rep.cats[i];
      if (filter && !`${q.name} ${q.description}`.toLowerCase().includes(filter)) continue;
      const row = el('div', 'chip-row lay-rule'), b = el('button', 'chip-row-main'), t = el('span', 'chip-row-name');
      t.append(el('b', '', q.name), ...(q.description && q.description !== q.name ? [el('small', '', q.description)] : []));
      b.append(t, el('span', 'chip-row-meta', `${q.n.toLocaleString('en-US')}${q.waived ? ` · ${q.waived.toLocaleString('en-US')} waived` : ''} ›`));
      b.onclick = () => { rule = i; limit = LIST; fill(); panel.content.scrollTop = 0; pz.render(); };
      row.append(b);
      out.push(row);
    }
    if (bad.length) out.push(el('p', 'chip-note', [`${many(rep.total, 'error')} in ${many(bad.length, 'rule')}${clean ? `, ${many(clean, 'other rule')} passed` : ''}.`, rep.kept < rep.total ? `The first ${rep.kept.toLocaleString('en-US')} can be looked at here.` : '', env.reports.length > 1 || name === ctx.name ? '' : `From ${name}.`].filter(Boolean).join(' ')));
    if (away) out.push(el('p', 'chip-note', `${many(away, 'error')} ${away === 1 ? 'is' : 'are'} not in the cell on screen.`));
    return out;
  }
  function oneRule() {
    const q = rep.cats[rule], list = byRule[rule], out = [];
    const back = el('button', 'chip-small lay-back', '‹ All rules');
    back.onclick = () => { rule = -1; fill(); pz.render(); };
    const head = el('div', 'lay-rule-head');
    head.append(back, el('b', '', q.name), ...(q.description && q.description !== q.name ? [el('p', '', q.description)] : []));
    out.push(head);
    const now = env.selected();
    list.slice(0, limit).forEach((i, n) => {
      const row = el('div', 'chip-row' + (i === now ? ' on' : '')), b = el('button', 'chip-row-main'), words = rep.words[i];
      b.append(el('span', 'chip-row-meta lay-n', String(n + 1)), el('span', 'chip-row-name', measure(i) || (words && words[0]) || 'no shape'), el('span', 'chip-row-meta', rep.waived[i] ? 'waived' : spot(i) || `in ${cellOf(i).name}`));
      b.onclick = () => env.show(i);
      row.append(b);
      row.dataset.err = i;
      out.push(row);
    });
    if (list.length > limit) { const b = el('button', 'chip-small', 'Show more'); b.style.margin = '8px 12px'; b.onclick = () => { limit += LIST * 2; const top = panel.content.scrollTop; fill(); panel.content.scrollTop = top; }; out.push(b); }
    else if (q.n > list.length) out.push(el('p', 'chip-note', `The first ${list.length.toLocaleString('en-US')} of ${q.n.toLocaleString('en-US')}.`));
    return out;
  }
  // The chosen error in the list, in view, without building the list anew.
  function follow(i) {
    if (!panel.isOpen() || rule < 0) return;
    if (i >= 0 && orderOf(i) >= limit) { limit = Math.ceil((orderOf(i) + 1) / LIST) * LIST; fill(); }
    for (const r of panel.content.querySelectorAll('[data-err]')) { const on = Number(r.dataset.err) === i; r.classList.toggle('on', on); if (on) r.scrollIntoView({ block: 'nearest' }); }
  }

  return {
    button, panel, load, use, place, draw, hit, boxOf, extent, step, follow, fill,
    ready: () => !!rep, report: () => rep, file: () => name, marking: () => marks,
    root: () => (rep && rep.top) || '',
    // The cell to open for an error that the one on screen doesn't have.
    home: (i) => cellOf(i).layoutName,
    openRule(i) { if (rule === rep.cat[i]) return; rule = rep.cat[i]; limit = LIST; fill(); },
    // -> what the card says about one error.
    about(i) {
      const q = rep.cats[rep.cat[i]], c = cellOf(i), top = rep.top && c.name !== rep.top && c.layoutName !== rootName;
      return {
        rule: q.name, description: q.description !== q.name ? q.description : '', measure: measure(i), spot: spot(i), words: rep.words[i] || [], waived: !!rep.waived[i],
        cell: top ? c.name : '', n: orderOf(i) + 1, of: byRule[rep.cat[i]].length,
      };
    },
    state: () => (rep || name ? { file: name, rule: rep && rule >= 0 ? rep.cats[rule].path : null, marks } : null),
    restore(s) { marks = s.marks !== false; if (rep && s.rule) rule = rep.cats.findIndex((q) => q.path.length === s.rule.length && q.path.every((p, k) => p === s.rule[k])); fill(); },
    context(sel) {
      if (!rep) return [];
      const q = rule >= 0 && rep.cats[rule], out = [`rule-check report ${name}: ${many(rep.total, 'error')} in ${many(rep.cats.filter((r) => r.n).length, 'rule')}`];
      if (q) out.push(`rule ${q.name}${q.description ? ` (${q.description.slice(0, 200)})` : ''}: ${many(q.n, 'error')}`);
      if (sel >= 0) { const a = this.about(sel); out.push(`selected error ${a.n} of ${a.of} of rule ${a.rule}: ${[a.measure, a.spot && `at (${a.spot}) µm`, a.cell && `in cell ${a.cell}`, ...a.words.map((w) => w.slice(0, 120))].filter(Boolean).join(', ')}`); }
      return out;
    },
  };
}
