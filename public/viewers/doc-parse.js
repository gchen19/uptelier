// What the Word viewer reads for itself, next to docx-preview: reviewers'
// comments, whether there are tracked changes, and which styles are headings. Pure.
import { child, kids, find, findAll } from './xml.js';

const textOf = (n) => {
  let s = '';
  for (const k of n.kids) { if (k.name === 't') s += k.text; else if (k.name === 'tab') s += '\t'; else if (k.name === 'br') s += '\n'; else if (k.name !== 'instrText' && k.name !== 'delText') s += textOf(k); if (k.name === 'p') s += '\n'; }
  return s;
};
export function readComments(xml) {
  const root = xml && (xml.name === 'comments' ? xml : find(xml, 'comments'));
  return root ? kids(root, 'comment').map((c) => ({ id: c.attrs['w:id'], author: c.attrs['w:author'] || 'Unknown', date: (c.attrs['w:date'] || '').slice(0, 10), text: textOf(c).trim() })) : [];
}
// style id -> heading level 1-9
export function headingStyles(xml) {
  const out = new Map(), base = new Map();
  if (!xml) return out;
  for (const s of findAll(xml, 'style')) {
    const id = s.attrs['w:styleId'], name = (child(s, 'name') || { attrs: {} }).attrs['w:val'] || '';
    const lvl = child(s, 'pPr', 'outlineLvl');
    const m = /^heading (\d)$/i.exec(name);
    if (m) out.set(id, Number(m[1])); else if (lvl && Number(lvl.attrs['w:val']) < 9) out.set(id, Number(lvl.attrs['w:val']) + 1); else if (/^title$/i.test(name)) out.set(id, 1);
    const b = child(s, 'basedOn');
    if (b) base.set(id, b.attrs['w:val']);
  }
  for (const id of base.keys()) { let b = id, n = 0; while (!out.has(b) && base.has(b) && n++ < 20) b = base.get(b); if (out.has(b)) out.set(id, out.get(b)); }
  return out;
}
// docx-preview's class name for a style id
export const styleClass = (id) => `docx_${id.replace(/[ .]+/g, '-').replace(/[&]+/g, 'and').toLowerCase()}`;
export const hasChanges = (text) => /<w:(ins|del|moveTo|moveFrom)\s/.test(text);

// Every <wp:inline> and <wp:anchor>, found with plain searches: one expression for
// it all takes minutes on a file made of openings without an end.
function eachDrawing(text, edit) {
  const open = /<wp:(inline|anchor)(?=[\s>])/g, out = [];
  let at = 0, m;
  while ((m = open.exec(text))) {
    const close = `</wp:${m[1]}>`, end = text.indexOf(close, open.lastIndex);
    if (end < 0) break;
    const stop = end + close.length;
    // One drawing's charts are named near its start; a longer one is not a chart.
    out.push(text.slice(at, m.index), stop - m.index < 65536 ? edit(text.slice(m.index, stop)) : text.slice(m.index, stop));
    at = open.lastIndex = stop;
  }
  out.push(text.slice(at));
  return out.join('');
}

// docx-preview knows pictures but not charts, so a chart is handed to it as a
// picture whose data is drawn here on demand. Also: positional tabs (headers with
// a left, middle and right part) become ordinary ones.
// -> { text, charts: Map relationship id -> { cx, cy } } with sizes in EMU
export function rewritePart(text) {
  const charts = new Map();
  if (text.includes('<w:ptab')) text = text.replace(/<w:ptab\b[^>]*\/>/g, '<w:tab/>');
  if (/drawingml\/2006\/chart"/.test(text)) {
    text = eachDrawing(text, (d) => {
      const c = /<a:graphicData\b[^>]*>\s*<c:chart\b[^>]*\br:id="([\w.-]+)"[^>]*(?:\/>|>\s*<\/c:chart>)\s*<\/a:graphicData>/.exec(d);
      const e = /<wp:extent\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(d);
      if (!c || !e) return d;
      charts.set(c[1], { cx: Number(e[1]), cy: Number(e[2]) });
      const P = 'http://schemas.openxmlformats.org/drawingml/2006/picture', R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
      return d.replace(c[0], () => `<a:graphicData uri="${P}"><pic:pic xmlns:pic="${P}"><pic:blipFill><a:blip xmlns:r="${R}" r:embed="${c[1]}"/></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${e[1]}" cy="${e[2]}"/></a:xfrm></pic:spPr></pic:pic></a:graphicData>`);
    });
  }
  return { text, charts };
}
// The width most pages have; the narrower of two equally common ones
export function usualWidth(list) {
  const n = new Map();
  for (const w of list) n.set(w, (n.get(w) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
}
