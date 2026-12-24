// A small XML reader for Office files. DOMParser isn't available in workers or
// in Node (where the tests run), and it keeps far more than the viewers need.
//
//   parseXml(text) -> { name, attrs, kids, text }
//
// Names lose their namespace prefix ("a:srgbClr" -> "srgbClr"), because writers
// choose their own prefixes. Attributes keep theirs, except that the r:… ones are
// also normalised to r:… by the usual prefix. `text` is the element's own text.
// Nothing is ever expanded except the five standard entities and character
// references: a DTD (the way to make a "billion laughs" file) is skipped.
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function unescapeXml(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|\w+);/gi, (m, e) => {
    if (e[0] === '#') {
      const c = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : '';
    }
    return Object.hasOwn(ENT, e) ? ENT[e] : m;
  });
}

const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
export function parseAttrs(src) {
  const out = {};
  if (src.indexOf('=') < 0) return out;
  ATTR.lastIndex = 0;
  let m;
  while ((m = ATTR.exec(src))) out[m[1]] = unescapeXml(m[2] !== undefined ? m[2] : m[3]);
  return out;
}

const MAX_DEPTH = 400; // far deeper than any real file; stops a hostile one

export function parseXml(text, { maxNodes = 2e6 } = {}) {
  const root = { name: '', attrs: {}, kids: [], text: '' };
  const stack = [root];
  let cur = root;
  let i = 0;
  let nodes = 0;
  const n = text.length;
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    if (lt > i && cur !== root) cur.text += unescapeXml(text.slice(i, lt));
    const c = text.charCodeAt(lt + 1);
    if (c === 33) { // <!-- -->, <![CDATA[ ]]>, <!DOCTYPE>
      if (text.startsWith('<!--', lt)) { const e = text.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue; }
      if (text.startsWith('<![CDATA[', lt)) {
        const e = text.indexOf(']]>', lt + 9);
        cur.text += text.slice(lt + 9, e < 0 ? n : e);
        i = e < 0 ? n : e + 3;
        continue;
      }
      let d = 0; // a DOCTYPE may hold an internal subset in [ ]
      let j = lt + 2;
      for (; j < n; j++) { const k = text[j]; if (k === '[') d++; else if (k === ']') d--; else if (k === '>' && d <= 0) break; }
      i = j + 1;
      continue;
    }
    if (c === 63) { const e = text.indexOf('?>', lt); i = e < 0 ? n : e + 2; continue; }
    // The end of the tag, ignoring a ">" inside a quoted attribute.
    const gt = tagEnd(text, lt + 1);
    if (gt < 0) break;
    let body = text.slice(lt + 1, gt);
    i = gt + 1;
    if (c === 47) { if (stack.length > 1) { stack.pop(); cur = stack[stack.length - 1]; } continue; }
    const selfClose = body.charCodeAt(body.length - 1) === 47;
    if (selfClose) body = body.slice(0, -1);
    const sp = body.search(/\s/);
    const full = sp < 0 ? body : body.slice(0, sp);
    const colon = full.indexOf(':');
    const node = { name: colon < 0 ? full : full.slice(colon + 1), attrs: sp < 0 ? {} : parseAttrs(body.slice(sp)), kids: [], text: '' };
    if (++nodes > maxNodes) throw new Error('This file is too complex to show here');
    cur.kids.push(node);
    if (!selfClose) {
      stack.push(node);
      cur = node;
      if (stack.length > MAX_DEPTH) throw new Error('This file is nested too deeply to show');
    }
  }
  return root;
}
const STOP = /["'>]/g;
function tagEnd(s, from) {
  STOP.lastIndex = from;
  for (let m; (m = STOP.exec(s));) {
    if (m[0] === '>') return m.index;
    const e = s.indexOf(m[0], m.index + 1);
    if (e < 0) return s.indexOf('>', from); // a quote that never closes: damaged, take the nearest
    STOP.lastIndex = e + 1;
  }
  return -1;
}

// Navigation. child(node, 'a', 'b') follows a path of first children.
export function child(node, ...path) {
  for (const p of path) {
    if (!node) return null;
    node = node.kids.find((k) => k.name === p) || null;
  }
  return node;
}
export function kids(node, name) { return node ? node.kids.filter((k) => k.name === name) : []; }
export function find(node, name) { // first descendant, depth first
  if (!node) return null;
  for (const k of node.kids) {
    if (k.name === name) return k;
    const r = find(k, name);
    if (r) return r;
  }
  return null;
}
export function findAll(node, name, out = []) {
  if (!node) return out;
  for (const k of node.kids) { if (k.name === name) out.push(k); findAll(k, name, out); }
  return out;
}
export const num = (v, d = 0) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
export const bool = (v, d = false) => (v === undefined || v === null ? d : v === '1' || v === 'true' || v === 'on');
