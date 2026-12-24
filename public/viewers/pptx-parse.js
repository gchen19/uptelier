// A .pptx file as plain drawing data: every inherited colour, font, size and
// position resolved through layout, master and theme. Pure (no DOM, no canvas),
// so it is unit tested and nothing in a deck can become markup or script; the
// drawing is in pptx-draw.js.
//
//   openDeck(buffer, presets) -> { width, height, slides: [{ hidden, name }], slide(i), media(part) }
//   slide(i) -> { bg, nodes, notes, title, text }      all sizes in points
import { openZip, relsOf } from './ooxml.js';
import { child, kids, find, findAll, num, bool } from './xml.js';
import { parseColor, parseFill, parseBlip, parseScheme, css, isColor } from './dml-color.js';
import { shapePaths, customDef, adjustments } from './pptx-geom.js';
import { parseChart } from './chart-parse.js';

const EMU = 12700; // per point
const pt = (v, d = 0) => num(v, d * EMU) / EMU;
const MAX_NODES = 6000; // per slide

export function openDeck(buf, presets) {
  const zip = openZip(buf, 'PowerPoint file');
  const rootRels = relsOf(zip, '');
  const main = [...rootRels.values()].find((r) => r.type === 'officeDocument');
  const presPart = main ? main.target : 'ppt/presentation.xml';
  const presXml = zip.xml(presPart);
  if (!presXml) throw new Error('This file has no slides in it');
  const pres = child(presXml, 'presentation');
  const presRels = relsOf(zip, presPart);
  const sz = child(pres, 'sldSz');
  // PowerPoint allows 1 to 56 inches; anything else would make no canvas or one without end
  const side = (v, dflt) => (v > 0 ? Math.min(4032, Math.max(72, v)) : dflt);
  const width = side(sz && pt(sz.attrs.cx), 720), height = side(sz && pt(sz.attrs.cy), 540);
  const list = kids(child(pres, 'sldIdLst'), 'sldId').map((s) => presRels.get(s.attrs['r:id'])).filter((r) => r && zip.has(r.target)).map((r) => r.target);
  if (!list.length) throw new Error('This presentation has no slides');

  const parts = new Map(); // layouts, masters and themes are shared between slides
  const load = (part) => {
    if (!parts.has(part)) parts.set(part, { part, xml: zip.xml(part), rels: relsOf(zip, part) });
    return parts.get(part);
  };
  const rel = (p, type) => { const r = [...p.rels.values()].find((x) => x.type === type); return r && zip.has(r.target) ? load(r.target) : null; };
  const tsRel = [...presRels.values()].find((r) => r.type === 'tableStyles');
  const tableStyles = tsRel && zip.has(tsRel.target) ? kids(child(zip.xml(tsRel.target), 'tblStyleLst'), 'tblStyle') : [];
  const defaults = child(pres, 'defaultTextStyle');
  const shared = { zip, presets, tableStyles, defaults, width, height };

  const slides = new Map();
  function slide(i) {
    if (slides.has(i)) return slides.get(i);
    const s = { part: list[i], xml: zip.xml(list[i]), rels: relsOf(zip, list[i]) };
    const out = new SlideReader(shared, s, rel, i + 1).read();
    if (slides.size > 60) slides.delete(slides.keys().next().value);
    slides.set(i, out);
    return out;
  }
  // Cheap facts for the overview, without building the slide.
  const info = list.map((part) => {
    const head = zip.size(part) < 4e6 ? zip.text(part).slice(0, 2000) : '';
    return { part, hidden: /<p:sld\b[^>]*\bshow="(0|false)"/.test(head) };
  });
  return { width, height, slides: info, slide, media: (p) => zip.bytes(p), names: zip.names };
}

const PH_BODY = new Set(['body', 'subTitle', 'obj', 'chart', 'tbl', 'clipArt', 'dgm', 'media', 'pic']);
const isTitle = (t) => t === 'title' || t === 'ctrTitle';

class SlideReader {
  constructor(shared, slide, rel, number) {
    Object.assign(this, shared);
    this.number = number;
    this.s = slide;
    this.layout = rel(slide, 'slideLayout');
    this.master = this.layout ? rel(this.layout, 'slideMaster') : null;
    this.themePart = this.master ? rel(this.master, 'theme') : null;
    this.theme = this.themePart ? child(this.themePart.xml, 'theme') : null;
    const sld = child(slide.xml, 'sld');
    const lay = this.layout && child(this.layout.xml, 'sldLayout');
    const mas = this.master && child(this.master.xml, 'sldMaster');
    this.roots = { sld, lay, mas };
    const map = { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' };
    Object.assign(map, mas && child(mas, 'clrMap') ? child(mas, 'clrMap').attrs : {});
    for (const r of [lay, sld]) { const o = child(r, 'clrMapOvr', 'overrideClrMapping'); if (o) Object.assign(map, o.attrs); }
    this.scheme = Object.assign(parseScheme(this.theme), { map });
    const fs = child(this.theme, 'themeElements', 'fontScheme');
    const face = (n, k) => { const f = child(fs, n, k); return f && f.attrs.typeface; };
    this.fonts = { mj: face('majorFont', 'latin') || 'Calibri', mn: face('minorFont', 'latin') || 'Calibri', mjea: face('majorFont', 'ea') || '', mnea: face('minorFont', 'ea') || '' };
    this.count = 0;
    this.text = [];
    this.title = '';
  }

  read() {
    const { sld, lay, mas } = this.roots;
    const nodes = [];
    const show = (r) => !r || bool(r.attrs.showMasterSp, true);
    if (show(sld)) {
      if (mas && show(lay)) this.tree(child(mas, 'cSld', 'spTree'), this.master, nodes, { decor: true });
      if (lay) this.tree(child(lay, 'cSld', 'spTree'), this.layout, nodes, { decor: true });
    }
    this.quiet = false;
    this.tree(child(sld, 'cSld', 'spTree'), this.s, nodes, {});
    return { bg: this.background(), nodes, notes: this.notes(), title: this.title.trim(), text: this.text.join('\n') };
  }

  notes() {
    const r = [...this.s.rels.values()].find((x) => x.type === 'notesSlide');
    const x = r && this.zip.xml(r.target);
    if (!x) return '';
    for (const sp of findAll(x, 'sp')) {
      const ph = child(sp, 'nvSpPr', 'nvPr', 'ph');
      if (ph && ph.attrs.type === 'body') {
        return kids(child(sp, 'txBody'), 'p').map((p) => p.kids.map((k) => (k.name === 'r' || k.name === 'fld' ? (child(k, 't') || { text: '' }).text : k.name === 'br' ? '\n' : '')).join('')).join('\n').trim();
      }
    }
    return '';
  }

  background() {
    const from = [[this.roots.sld, this.s], [this.roots.lay, this.layout], [this.roots.mas, this.master]];
    for (const [root, part] of from) {
      const bg = child(root, 'cSld', 'bg');
      if (!bg) continue;
      const pr = child(bg, 'bgPr');
      if (pr) return parseFill(pr, this.scheme, null, this.media(part)) || null;
      const ref = child(bg, 'bgRef');
      if (ref) return this.themeFill(num(ref.attrs.idx), parseColor(ref, this.scheme));
    }
    return null;
  }

  media(part) { return (id) => { const r = id && part && part.rels.get(id); return r && !r.external ? r.target : null; }; }

  // fillRef/bgRef: an index into the theme's fills, recoloured with phClr.
  themeFill(idx, ph) {
    if (!idx || idx === 1000) return { t: 'none' };
    const fmt = child(this.theme, 'themeElements', 'fmtScheme');
    const l = child(fmt, idx > 1000 ? 'bgFillStyleLst' : 'fillStyleLst');
    const n = l && l.kids[(idx > 1000 ? idx - 1001 : idx - 1)];
    if (!n) return ph ? { t: 'solid', c: css(ph) } : { t: 'none' };
    return parseFill({ kids: [n] }, this.scheme, ph, this.media(this.themePart));
  }

  tree(tree, part, out, opt) {
    for (const n of tree ? tree.kids : []) this.node(n, part, out, opt);
  }

  node(n, part, out, opt) {
    if (n.name === 'AlternateContent') {
      // New drawing types come with a picture for programs that don't know them.
      const choice = kids(n, 'Choice').find((c) => !find(c, 'chart') || !/^cx/.test(c.attrs.Requires || ''));
      const pick = choice && !/^(cx|am3d)/.test(choice.attrs.Requires || '') ? choice : child(n, 'Fallback') || choice;
      for (const k of pick ? pick.kids : []) this.node(k, part, out, opt);
      return;
    }
    if (!['sp', 'pic', 'cxnSp', 'grpSp', 'graphicFrame'].includes(n.name)) return;
    if (++this.count > MAX_NODES) return;
    const nv = n.kids.find((k) => /^nv/.test(k.name));
    const cNv = child(nv, 'cNvPr');
    if (cNv && bool(cNv.attrs.hidden)) return;
    const ph = child(nv, 'nvPr', 'ph');
    if (opt.decor && ph) return; // a layout's placeholders are prompts, not content
    if (n.name === 'grpSp') { this.group(n, part, out, opt); return; }
    if (n.name === 'graphicFrame') { this.frame(n, part, out, opt, cNv); return; }
    const inherit = ph ? this.placeholder(ph) : [];
    const sps = [n, ...inherit].map((x) => child(x, 'spPr'));
    let xfrm = null;
    for (const p of sps) { xfrm = child(p, 'xfrm'); if (xfrm && child(xfrm, 'ext')) break; }
    if (!xfrm) return;
    const box = this.box(xfrm, opt.map);
    const style = [n, ...inherit].map((x) => child(x, 'style')).find(Boolean) || null;
    const geomP = sps.find((p) => p && (child(p, 'prstGeom') || child(p, 'custGeom')));
    const geom = this.geometry(geomP, box);
    const node = { k: n.name === 'pic' ? 'pic' : 'shape', box, paths: geom.paths, name: (cNv && cNv.attrs.name) || '' };
    const conn = n.name === 'cxnSp' || (geom.name && /^(line|straightConnector1)$/.test(geom.name));

    // Fill: the shape, then what it inherits, then its style reference.
    let fill;
    // A style on the shape itself outranks whatever its placeholder inherits.
    const own = child(n, 'style') && inherit.length ? sps.slice(0, 1) : sps;
    for (const p of own) { fill = parseFill(p, this.scheme, null, this.media(part)); if (fill) break; }
    const ref = (k) => { const r = child(style, k); return r ? { idx: num(r.attrs.idx, r.attrs.idx === 'minor' ? 1 : 0), c: parseColor(r, this.scheme) } : null; };
    const fr = ref('fillRef');
    if (!fill && fr && (fr.idx || own === sps)) fill = this.themeFill(fr.idx, fr.c);
    if (!fill && own !== sps) for (const p of sps.slice(1)) { fill = parseFill(p, this.scheme, null, this.media(part)); if (fill) break; }
    if (fill && fill.t === 'group') fill = opt.fill || null;
    node.fill = conn || !fill || fill.t === 'none' ? null : fill;
    const lr = ref('lnRef');
    node.line = this.line(lr && lr.idx ? own : sps, lr, part);
    node.shadow = this.shadow(own, ref('effectRef'));

    if (n.name === 'pic') {
      node.img = parseBlip(child(n, 'blipFill') || { kids: [] }, this.media(part));
      node.alt = (cNv && (cNv.attrs.descr || cNv.attrs.name)) || '';
      const nvPr = child(nv, 'nvPr');
      node.media = !!(child(nvPr, 'videoFile') || child(nvPr, 'audioFile'));
    } else {
      const tx = child(n, 'txBody');
      if (tx) {
        const type = ph ? ph.attrs.type || 'obj' : null;
        const layers = [this.defaults];
        const ts = this.roots.mas && child(this.roots.mas, 'txStyles');
        if (type) layers.push(child(ts, isTitle(type) ? 'titleStyle' : PH_BODY.has(type) ? 'bodyStyle' : 'otherStyle'));
        for (const x of inherit.slice().reverse()) layers.push(child(x, 'txBody', 'lstStyle'));
        layers.push(child(tx, 'lstStyle'));
        const fontRef = child(style, 'fontRef');
        node.text = this.body(tx, layers, [tx, ...inherit.map((x) => child(x, 'txBody'))].map((t) => child(t, 'bodyPr')), part, {
          color: fontRef && fontRef.kids.some(isColor) ? css(parseColor(fontRef, this.scheme)) : null, major: fontRef && fontRef.attrs.idx === 'major', after: own !== sps ? layers.length - 2 : 0,
        });
        if (node.text) {
          node.text.rect = geom.rect;
          // SmartArt places the words in a box of their own.
          const tx2 = child(n, 'txXfrm');
          if (tx2 && child(tx2, 'ext')) { const t = this.box(tx2, opt.map); node.text.rect = [t.x - box.x, t.y - box.y, t.x - box.x + t.w, t.y - box.y + t.h]; node.text.rot += t.rot; }
          const plain = node.text.paras.map((p) => p.runs.map((r) => r.t).join('')).join('\n');
          if (type && isTitle(type) && !this.title) this.title = plain.replace(/\s+/g, ' ');
          if (!opt.decor && plain.trim()) this.text.push(plain);
        }
      }
    }
    out.push(node);
  }

  // The same placeholder on the layout and on the master, nearest first.
  placeholder(ph) {
    const type = ph.attrs.type || 'obj', idx = ph.attrs.idx;
    const search = (root, byIdx) => {
      const all = findAll(child(root, 'cSld', 'spTree'), 'ph').map((p) => p);
      if (!all.length) return null;
      const sps = findAll(child(root, 'cSld', 'spTree'), 'sp').concat(findAll(child(root, 'cSld', 'spTree'), 'pic'));
      const of = (f) => sps.find((s) => { const p = child(s.kids.find((k) => /^nv/.test(k.name)), 'nvPr', 'ph'); return p && f(p.attrs); });
      const same = (a, b) => a === b || (isTitle(a) && isTitle(b)) || (PH_BODY.has(a) && PH_BODY.has(b));
      return (byIdx && idx !== undefined && of((a) => a.idx === idx)) || of((a) => (a.type || 'obj') === type) || of((a) => same(a.type || 'obj', type)) || null;
    };
    const out = [];
    const l = search(this.roots.lay, true);
    if (l) out.push(l);
    const lt = l && child(l.kids.find((k) => /^nv/.test(k.name)), 'nvPr', 'ph');
    const saved = ph.attrs.type;
    if (!saved && lt && lt.attrs.type) { const m = this.placeholderIn(this.roots.mas, lt.attrs.type); if (m) out.push(m); } else { const m = search(this.roots.mas, false); if (m) out.push(m); }
    return out;
  }
  placeholderIn(root, type) {
    const same = (a) => a === type || (isTitle(a) && isTitle(type)) || (PH_BODY.has(a) && PH_BODY.has(type));
    return findAll(child(root, 'cSld', 'spTree'), 'sp').find((s) => { const p = child(s, 'nvSpPr', 'nvPr', 'ph'); return p && same(p.attrs.type || 'obj'); }) || null;
  }

  box(xfrm, map) {
    const off = child(xfrm, 'off'), ext = child(xfrm, 'ext');
    let x = pt(off && off.attrs.x), y = pt(off && off.attrs.y), w = Math.max(0, pt(ext && ext.attrs.cx)), h = Math.max(0, pt(ext && ext.attrs.cy));
    if (map) {
      // A shape on its side inside a stretched group swaps the two scales.
      const rot = Math.abs(((num(xfrm.attrs.rot) / 60000) % 180 + 180) % 180 - 90) < 45;
      const cx = map.x + (x + w / 2 - map.cx) * map.sx, cy = map.y + (y + h / 2 - map.cy) * map.sy;
      w *= rot ? map.sy : map.sx; h *= rot ? map.sx : map.sy;
      x = cx - w / 2; y = cy - h / 2;
    }
    return { x, y, w, h, rot: num(xfrm.attrs.rot) / 60000, fh: bool(xfrm.attrs.flipH), fv: bool(xfrm.attrs.flipV) };
  }

  group(n, part, out, opt) {
    const pr = child(n, 'grpSpPr');
    const xf = child(pr, 'xfrm');
    let map = opt.map;
    let target = out;
    if (xf && child(xf, 'ext')) {
      const box = this.box(xf, opt.map);
      const co = child(xf, 'chOff'), ce = child(xf, 'chExt');
      const cw = ce ? pt(ce.attrs.cx) : box.w, ch = ce ? pt(ce.attrs.cy) : box.h;
      map = { x: box.x, y: box.y, cx: co ? pt(co.attrs.x) : box.x, cy: co ? pt(co.attrs.y) : box.y, sx: cw ? box.w / cw : 1, sy: ch ? box.h / ch : 1 };
      if (box.rot || box.fh || box.fv) { const g = { k: 'group', box, kids: [] }; out.push(g); target = g.kids; }
    }
    const fill = parseFill(pr, this.scheme, null, this.media(part));
    this.tree(n, part, target, { ...opt, map, fill: fill && fill.t !== 'group' ? fill : opt.fill });
  }

  geometry(pr, box) {
    const cust = child(pr, 'custGeom'), prst = child(pr, 'prstGeom');
    if (cust) return { ...this.scaled(customDef(cust), box, {}), name: 'custom' };
    const name = prst ? prst.attrs.prst : 'rect';
    const def = Object.prototype.hasOwnProperty.call(this.presets, name) ? this.presets[name] : this.presets.rect;
    return { ...this.scaled(def, box, prst ? adjustments(prst) : {}), name };
  }
  // Guides are computed in EMU: some formulas have absolute constants.
  scaled(def, box, adj) {
    const g = shapePaths(def, box.w * EMU, box.h * EMU, adj);
    for (const p of g.paths) p.cmds = p.cmds.map((c) => c.map((v, i) => (i ? v / EMU : v)));
    return { paths: g.paths, rect: g.rect.map((v) => v / EMU) };
  }

  line(sps, ref, part) {
    const lns = sps.map((p) => child(p, 'ln')).filter(Boolean);
    let base = null;
    if (ref && ref.idx) base = (child(this.theme, 'themeElements', 'fmtScheme', 'lnStyleLst') || { kids: [] }).kids[ref.idx - 1] || null;
    if (!lns.length && !base) return ref && ref.idx ? { c: css(ref.c), w: 0.75 } : null;
    let fill, w, dash, head, tail, cap;
    for (const l of lns) {
      fill = fill || parseFill(l, this.scheme, null, this.media(part));
      if (w === undefined && l.attrs.w !== undefined) w = pt(l.attrs.w);
      dash = dash || child(l, 'prstDash'); head = head || child(l, 'headEnd'); tail = tail || child(l, 'tailEnd'); cap = cap || l.attrs.cap;
    }
    if (base) {
      fill = fill || parseFill(base, this.scheme, ref.c, () => null);
      if (w === undefined && base.attrs.w !== undefined) w = pt(base.attrs.w);
      dash = dash || child(base, 'prstDash');
    }
    if (!fill || fill.t === 'none') return null;
    const end = (e) => (e && e.attrs.type && e.attrs.type !== 'none' ? { type: e.attrs.type, w: e.attrs.w || 'med', l: e.attrs.len || 'med' } : null);
    return {
      c: fill.t === 'solid' ? fill.c : fill.t === 'grad' ? fill.stops[0][1] : fill.fg || '#000', w: w === undefined ? 0.75 : w,
      dash: dash && dash.attrs.val !== 'solid' ? dash.attrs.val : null, cap: { rnd: 'round', sq: 'square' }[cap] || 'butt', head: end(head), tail: end(tail),
    };
  }

  shadow(sps, ref) {
    let lst = null, ph = null;
    for (const p of sps) { lst = child(p, 'effectLst'); if (lst) break; }
    if (!lst && ref && ref.idx) {
      const st = (child(this.theme, 'themeElements', 'fmtScheme', 'effectStyleLst') || { kids: [] }).kids[ref.idx - 1];
      lst = child(st, 'effectLst'); ph = ref.c;
    }
    const s = child(lst, 'outerShdw');
    if (!s) return null;
    const c = parseColor(s, this.scheme, ph);
    const a = (num(s.attrs.dir) / 60000) * Math.PI / 180, d = pt(s.attrs.dist);
    return c ? { c: css(c), blur: pt(s.attrs.blurRad), x: d * Math.cos(a), y: d * Math.sin(a) } : null;
  }

  // --- Text ----------------------------------------------------------------
  font(name, major) {
    if (!name) return major ? this.fonts.mj : this.fonts.mn;
    if (name[0] !== '+') return name;
    return name.startsWith('+mj') ? (name.endsWith('ea') && this.fonts.mjea) || this.fonts.mj : (name.endsWith('ea') && this.fonts.mnea) || this.fonts.mn;
  }
  runProps(into, r) {
    if (!r) return into;
    const a = r.attrs;
    if (a.sz) into.size = num(a.sz) / 100;
    if (a.b !== undefined) into.b = bool(a.b);
    if (a.i !== undefined) into.i = bool(a.i);
    if (a.u !== undefined) into.u = a.u !== 'none';
    if (a.strike !== undefined) into.s = a.strike !== 'noStrike';
    if (a.baseline !== undefined) into.base = num(a.baseline) / 1e5;
    if (a.cap !== undefined) into.cap = a.cap;
    if (a.spc !== undefined) into.spc = num(a.spc) / 100;
    const f = parseFill(r, this.scheme, null, () => null);
    if (f) into.color = f.t === 'solid' ? f.c : f.t === 'grad' ? f.stops[0][1] : f.t === 'none' ? 'rgba(0,0,0,0)' : f.fg;
    const l = child(r, 'latin');
    if (l && l.attrs.typeface) into.font = l.attrs.typeface;
    const hl = child(r, 'highlight');
    if (hl) into.hl = css(parseColor(hl, this.scheme));
    const link = child(r, 'hlinkClick');
    if (link && link.attrs['r:id']) into.link = link.attrs['r:id'];
    return into;
  }
  paraProps(into, p) {
    if (!p) return into;
    const a = p.attrs;
    if (a.algn) into.align = a.algn;
    if (a.marL !== undefined) into.marL = pt(a.marL);
    if (a.marR !== undefined) into.marR = pt(a.marR);
    if (a.indent !== undefined) into.indent = pt(a.indent);
    if (a.rtl !== undefined) into.rtl = bool(a.rtl);
    if (a.defTabSz !== undefined) into.tab = pt(a.defTabSz);
    for (const k of p.kids) {
      if (k.name === 'lnSpc' || k.name === 'spcBef' || k.name === 'spcAft') {
        const q = k.kids[0];
        if (q) into[k.name] = q.name === 'spcPct' ? { pct: num(q.attrs.val) / 1e5 } : { pts: num(q.attrs.val) / 100 };
      } else if (k.name === 'buNone') into.bu = null;
      else if (k.name === 'buChar') into.bu = { ch: k.attrs.char || '•' };
      else if (k.name === 'buAutoNum') into.bu = { num: k.attrs.type || 'arabicPeriod', start: num(k.attrs.startAt, 1) };
      else if (k.name === 'buBlip') into.bu = { ch: '•' };
      else if (k.name === 'buClr') into.buColor = css(parseColor(k, this.scheme));
      else if (k.name === 'buClrTx') into.buColor = null;
      else if (k.name === 'buSzPct') into.buSize = num(k.attrs.val) / 1e5;
      else if (k.name === 'buSzPts') into.buPts = num(k.attrs.val) / 100;
      else if (k.name === 'buFont') into.buFont = k.attrs.typeface;
      else if (k.name === 'tabLst') into.tabs = kids(k, 'tab').map((t) => ({ pos: pt(t.attrs.pos), al: t.attrs.algn || 'l' }));
      else if (k.name === 'defRPr') into.r = this.runProps({ ...(into.r || {}) }, k);
    }
    return into;
  }

  body(tx, layers, bodies, part, base = {}) {
    const attr = (k, d) => { for (const b of bodies) if (b && b.attrs[k] !== undefined) return b.attrs[k]; return d; };
    const fit = bodies.map((b) => b && b.kids.find((k) => /Autofit$/.test(k.name))).find(Boolean);
    const counters = [];
    let any = false;
    const paras = kids(tx, 'p').map((p) => {
      const pPr = child(p, 'pPr');
      const lvl = Math.min(8, num(pPr && pPr.attrs.lvl));
      const pp = { r: { size: 18, color: base.color || css(parseColor({ name: 'schemeClr', attrs: { val: 'tx1' }, kids: [] }, this.scheme)) } };
      layers.forEach((l, i) => {
        this.paraProps(pp, child(l, 'defPPr'));
        this.paraProps(pp, child(l, `lvl${lvl + 1}pPr`));
        // The shape's own style colour beats the document defaults, not its list styles.
        if (i === (base.after || 0) && base.color) pp.r.color = base.color;
      });
      this.paraProps(pp, pPr);
      const runs = [];
      const add = (t, rPr, extra) => {
        const r = this.runProps({ ...pp.r }, rPr);
        r.font = this.font(r.font, base.major);
        if (r.link) { const l = part.rels.get(r.link); r.href = l && l.external ? l.target : null; if (!rPr || !child(rPr, 'solidFill')) r.color = css(parseColor({ name: 'schemeClr', attrs: { val: 'hlink' }, kids: [] }, this.scheme)); r.u = true; }
        delete r.link;
        runs.push({ t, ...r, ...extra });
      };
      for (const k of p.kids) {
        if (k.name === 'r') add((child(k, 't') || { text: '' }).text, child(k, 'rPr'));
        else if (k.name === 'br') add('\n', child(k, 'rPr'));
        else if (k.name === 'fld') add(/slidenum/i.test(k.attrs.type || '') ? String(this.number) : (child(k, 't') || { text: '' }).text, child(k, 'rPr'));
        else if (k.name === 'm' || k.name === 'AlternateContent') { const t = findAll(k, 't').map((x) => x.text).join(''); if (t) add(t, null, { i: true, font: 'Cambria Math' }); }
      }
      const endP = child(p, 'endParaRPr');
      if (!runs.length) add('', endP);
      if (runs.some((r) => r.t.trim())) any = true;
      // Numbering restarts after a less indented paragraph or a different format.
      let bu = pp.bu || null;
      const blank = !runs.some((r) => r.t.trim());
      if (bu && bu.num && !blank) {
        const c = counters[lvl];
        counters[lvl] = c && c.f === bu.num && c.start === bu.start ? { ...c, n: c.n + 1 } : { f: bu.num, start: bu.start, n: bu.start };
        counters.length = lvl + 1;
        bu = { ch: autoNumber(counters[lvl].n, bu.num) };
      } else if (!blank) counters.length = bu ? lvl : Math.min(counters.length, lvl);
      const first = runs[0];
      return {
        runs, align: pp.align || 'l', marL: pp.marL || 0, marR: pp.marR || 0, indent: pp.indent || 0, rtl: !!pp.rtl, tabs: pp.tabs || null, tab: pp.tab || 72,
        ln: pp.lnSpc || { pct: 1 }, bef: pp.spcBef || { pts: 0 }, aft: pp.spcAft || { pts: 0 },
        bu: bu && !blank ? { ch: bu.ch, color: pp.buColor || first.color, size: pp.buPts || first.size * (pp.buSize || 1), font: pp.buFont && pp.buFont[0] !== '+' ? pp.buFont : first.font } : null,
      };
    });
    if (!any) return null;
    return {
      paras, anchor: attr('anchor', 't'), center: bool(attr('anchorCtr')), wrap: attr('wrap', 'square') !== 'none', vert: attr('vert', 'horz'),
      ins: [pt(attr('lIns'), 7.2), pt(attr('tIns'), 3.6), pt(attr('rIns'), 7.2), pt(attr('bIns'), 3.6)], cols: Math.max(1, Math.min(16, Math.round(num(attr('numCol'), 1)) || 1)), colGap: pt(attr('spcCol'), 0),
      scale: fit && fit.name === 'normAutofit' ? num(fit.attrs.fontScale, 1e5) / 1e5 : 1, lnReduce: fit ? num(fit.attrs.lnSpcReduction) / 1e5 : 0, rot: num(attr('rot')) / 60000,
    };
  }

  // --- Tables, charts, diagrams, embedded objects ---------------------------
  frame(n, part, out, opt, cNv) {
    const xf = child(n, 'xfrm');
    if (!xf) return;
    const box = this.box(xf, opt.map);
    const data = child(n, 'graphic', 'graphicData');
    const missing = (label) => out.push({ k: 'missing', box, label });
    if (!data) return;
    const tbl = child(data, 'tbl');
    if (tbl) { out.push(this.table(tbl, box, part)); return; }
    const ch = child(data, 'chart');
    if (ch) {
      const r = part.rels.get(ch.attrs['r:id']);
      try {
        const x = r && this.zip.xml(r.target);
        if (!x) throw new Error('missing');
        const cRels = relsOf(this.zip, r.target);
        const chart = parseChart(x, this.scheme, this.media({ rels: cRels }));
        chart.font = this.fonts.mn;
        out.push({ k: 'chart', box, chart, scheme: this.scheme });
        const s = chart.groups.flatMap((g) => g.series.map((q) => q.name)).filter(Boolean);
        this.text.push(`[chart${chart.title ? `: ${chart.title}` : ''}${s.length ? ` (${s.join(', ')})` : ''}]`);
      } catch (_) { missing((cNv && cNv.attrs.descr) || 'Chart type not supported'); }
      return;
    }
    const ids = child(data, 'relIds');
    if (ids) { // SmartArt: PowerPoint saves the drawing it last laid out
      const dm = part.rels.get(ids.attrs['r:dm']);
      const dx = dm && this.zip.xml(dm.target);
      const ext = dx && find(dx, 'dataModelExt');
      const dr = (ext && part.rels.get(ext.attrs.relId)) || [...part.rels.values()].find((r) => r.type === 'diagramDrawing');
      const x = dr && this.zip.xml(dr.target);
      const tree = x && find(x, 'spTree');
      if (!tree) { missing('SmartArt without a saved picture'); return; }
      const dpart = { part: dr.target, xml: x, rels: relsOf(this.zip, dr.target) };
      this.tree(tree, dpart, out, { ...opt, map: { x: box.x, y: box.y, cx: 0, cy: 0, sx: 1, sy: 1 } });
      return;
    }
    const pic = find(data, 'pic');
    if (pic) { this.node(pic, part, out, { ...opt }); return; }
    missing('Embedded object');
  }

  table(tbl, box, part) {
    const pr = child(tbl, 'tblPr');
    const on = (k) => pr && bool(pr.attrs[k]);
    const id = pr && child(pr, 'tableStyleId') ? child(pr, 'tableStyleId').text.trim().toUpperCase() : '';
    const style = this.tableStyles.find((s) => (s.attrs.styleId || '').toUpperCase() === id) || null;
    const cols = kids(child(tbl, 'tblGrid'), 'gridCol').map((c) => pt(c.attrs.w));
    const sum = cols.reduce((a, b) => a + b, 0) || 1;
    // The frame's width wins when a writer left the grid alone.
    const rows = kids(tbl, 'tr');
    const nR = rows.length, nC = cols.length;
    const look = style ? (r, c) => this.styleParts(style, r, c, nR, nC, on) : builtinTable(id, on, nR, nC, this.scheme);
    const outRows = rows.slice(0, 500).map((tr, r) => ({
      h: pt(tr.attrs.h),
      cells: kids(tr, 'tc').map((tc, c) => {
        if (bool(tc.attrs.hMerge) || bool(tc.attrs.vMerge)) return null;
        const p = child(tc, 'tcPr');
        const st = look(r, c);
        const own = parseFill(p, this.scheme, null, this.media(part));
        const borders = {};
        for (const [k, tag] of [['l', 'lnL'], ['r', 'lnR'], ['t', 'lnT'], ['b', 'lnB']]) {
          const l = child(p, tag);
          const f = l && parseFill(l, this.scheme, null, () => null);
          if (f) borders[k] = f.t === 'none' ? null : { c: f.c || '#000', w: l.attrs.w ? pt(l.attrs.w) : 1, dash: (child(l, 'prstDash') || { attrs: {} }).attrs.val };
          else if (st.borders && st.borders[k]) borders[k] = st.borders[k];
        }
        const tx = child(tc, 'txBody');
        const base = { color: st.color || null };
        const text = tx ? this.body(tx, [this.defaults, child(tx, 'lstStyle')], [child(tx, 'bodyPr')], part, base) : null;
        if (text) {
          if (st.b) for (const q of text.paras) for (const run of q.runs) if (run.b === undefined) run.b = true;
          const a = (k, d) => (p && p.attrs[k] !== undefined ? pt(p.attrs[k]) : d);
          text.ins = [a('marL', 7.2), a('marT', 3.6), a('marR', 7.2), a('marB', 3.6)];
          text.anchor = (p && p.attrs.anchor) || 't';
          text.vert = (p && p.attrs.vert) || 'horz';
        }
        return { text, fill: own ? (own.t === 'none' ? null : own) : st.fill || null, borders, cs: span(tc.attrs.gridSpan), rs: span(tc.attrs.rowSpan) };
      }),
    }));
    this.text.push(outRows.map((r) => r.cells.map((c) => (c && c.text ? c.text.paras.map((p) => p.runs.map((x) => x.t).join('')).join(' ') : '')).join(' | ')).join('\n'));
    return { k: 'table', box, cols: cols.map((w) => (Math.abs(sum - box.w) > sum * 0.02 && box.w ? (w * box.w) / sum : w)), rows: outRows };
  }

  // A table style from tableStyles.xml: later parts override earlier ones.
  styleParts(style, r, c, nR, nC, on) {
    const names = ['wholeTbl'];
    const r0 = on('firstRow') ? r - 1 : r, c0 = on('firstCol') ? c - 1 : c;
    if (on('bandRow') && r0 >= 0) names.push(r0 % 2 ? 'band2H' : 'band1H');
    if (on('bandCol') && c0 >= 0) names.push(c0 % 2 ? 'band2V' : 'band1V');
    if (on('lastCol') && c === nC - 1) names.push('lastCol');
    if (on('firstCol') && c === 0) names.push('firstCol');
    if (on('lastRow') && r === nR - 1) names.push('lastRow');
    if (on('firstRow') && r === 0) names.push('firstRow');
    const out = { borders: {} };
    for (const n of names) {
      const p = child(style, n);
      if (!p) continue;
      const tx = child(p, 'tcTxStyle'), tc = child(p, 'tcStyle');
      if (tx) { const col = tx.kids.find(isColor); if (col) out.color = css(parseColor(col, this.scheme)); if (tx.attrs.b === 'on') out.b = true; }
      const fill = parseFill(child(tc, 'fill'), this.scheme, null, () => null);
      const fr = child(tc, 'fillRef');
      if (fill) out.fill = fill.t === 'none' ? null : fill; else if (fr) out.fill = this.themeFill(num(fr.attrs.idx), parseColor(fr, this.scheme));
      const bd = child(tc, 'tcBdr');
      const line = (k) => {
        const b = child(bd, k);
        const l = child(b, 'ln');
        if (l) { const f = parseFill(l, this.scheme, null, () => null); return f ? (f.t === 'none' ? null : { c: f.c || '#000', w: l.attrs.w ? pt(l.attrs.w) : 1 }) : undefined; }
        const lr = child(b, 'lnRef');
        return lr ? (num(lr.attrs.idx) ? { c: css(parseColor(lr, this.scheme)), w: 1 } : null) : undefined;
      };
      const whole = n === 'wholeTbl' || /^band/.test(n);
      const set = (k, v) => { if (v !== undefined) out.borders[k] = v; };
      set('l', line(whole && c > 0 ? 'insideV' : 'left')); set('r', line(whole && c < nC - 1 ? 'insideV' : 'right'));
      set('t', line(n === 'wholeTbl' && r > 0 ? 'insideH' : 'top')); set('b', line(n === 'wholeTbl' && r < nR - 1 ? 'insideH' : 'bottom'));
    }
    return out;
  }
}

// PowerPoint's own table styles are named by id and not always written to the
// file (python-pptx never does). These are the ones generators use.
const MEDIUM2 = {
  '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}': 'accent1', '{21E4AEA4-8DFA-4A89-87EB-49C32662AFE0}': 'accent2', '{F5AB1C69-6EDB-4FF4-983F-18BD219EF322}': 'accent3',
  '{00A15C55-8517-42AA-B614-E9B94910E393}': 'accent4', '{7DF18680-E054-41AD-8BC1-D1AEF772440D}': 'accent5', '{93296810-A885-4BE3-A3E7-6D5BEEA58F35}': 'accent6', '{073A0DAA-6AF3-43AB-8588-CEC1D06C72B9}': 'dk1',
};
function builtinTable(id, on, nR, nC, scheme) {
  if (id === '{5940675A-B579-460E-94D1-54222C63F5DA}') { const l = { c: css(parseColor(sc('tx1'), scheme)), w: 1 }; return () => ({ borders: { l, r: l, t: l, b: l } }); }
  const acc = MEDIUM2[id];
  if (!acc) return () => ({});
  const col = (tint) => ({ t: 'solid', c: css(parseColor(sc(acc, tint), scheme)) });
  const main = col(), band1 = col(40000), band2 = col(20000), white = css(parseColor(sc('lt1'), scheme)), dark = css(parseColor(sc('dk1'), scheme));
  const w1 = { c: white, w: 1 }, w3 = { c: white, w: 3 };
  return (r, c) => {
    const head = on('firstRow') && r === 0, foot = on('lastRow') && r === nR - 1, edge = (on('firstCol') && c === 0) || (on('lastCol') && c === nC - 1);
    const strong = head || foot || edge;
    const r0 = on('firstRow') ? r - 1 : r;
    return {
      fill: strong ? main : on('bandRow') && r0 % 2 === 0 ? band1 : band2, color: strong ? white : dark, b: strong,
      borders: { l: w1, r: w1, t: foot ? w3 : w1, b: head ? w3 : w1 },
    };
  };
}
const sc = (val, tint) => ({ name: 'schemeClr', attrs: { val }, kids: tint ? [{ name: 'tint', attrs: { val: String(tint) }, kids: [] }] : [] });

const span = (v) => Math.max(1, Math.min(1000, Math.round(num(v, 1)) || 1));
export function autoNumber(n, f) {
  n = Math.max(1, Math.min(32767, Math.round(n) || 1)); // PowerPoint's own range
  const alpha = (k) => { let s = ''; while (k > 0) { k--; s = String.fromCharCode(97 + (k % 26)) + s; k = Math.floor(k / 26); } return s; };
  const roman = (k) => { let s = ''; for (const [v, r] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]) while (k >= v) { s += r; k -= v; } return s; };
  let s = /^alpha/.test(f) ? alpha(n) : /^roman/.test(f) ? roman(n) : String(n);
  if (/Uc/.test(f)) s = s.toUpperCase();
  return /ParenBoth$/.test(f) ? `(${s})` : /ParenR$/.test(f) ? `${s})` : /Period$/.test(f) ? `${s}.` : s;
}
