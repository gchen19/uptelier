// The element factory docx-preview builds a document with. The library copies
// values out of the file into elements and style sheets; this is the gate they
// pass: known element names only, a short list of attributes, no addresses except
// blobs made here, links checked. Style text is collected instead of inserted,
// parsed by the browser into an inert sheet, and filtered rule by rule.
import { safeHref } from './doc-ui.js';

const HTML = new Set('a article br col colgroup dd del div em footer header img ins li ol p rp rt ruby s section span sub sup table tbody td th tr u ul'.split(' '));
const SVG = new Set('svg g path rect ellipse circle line polyline polygon image text foreignObject defs'.split(' '));
const MATHML = /^(math|m[a-z]+)$/;
const PROPS = new Set(['colSpan', 'rowSpan', 'lang', 'dir', 'dateTime']);
const XHTML = 'http://www.w3.org/1999/xhtml';
const NS = { svg: 'http://www.w3.org/2000/svg', math: 'http://www.w3.org/1998/Math/MathML' };
const okValue = (v) => !/url\s*\(|image-set|expression|javascript:/i.test(v) || /^\s*url\(["']?blob:[^)]*\)\s*$/i.test(v);

// Symbol and Wingdings put their signs in the private area of Unicode, where a
// phone without those fonts shows nothing. The usual bullets and marks:
const SIGNS = { 'b7': '\u2022', 'a7': '\u25aa', 'a8': '\u25fb', 'd8': '\u27a4', 'fc': '\u2714', 'fb': '\u2718', '76': '\u2756', 'e0': '\u2192', 'e8': '\u2794', '71': '\u2751', '6e': '\u25a0', '6c': '\u25cf', 'fe': '\u2611', '57': '\u03a9', '6f': '\u2610', 'b0': '\u00b0', 'b1': '\u00b1', 'b4': '\u00d7', 'b3': '\u2265', 'a3': '\u2264', 'b9': '\u2260', 'bb': '\u2248', '44': '\u0394', '2d': '\u2212', 'f0': '\u21e8', '4a': '\u263a' };
const symbols = (s) => s.replace(/[\uf000-\uf0ff]/g, (c) => SIGNS[(c.charCodeAt(0) - 0xf000).toString(16).padStart(2, '0')] || '\u25aa');

// Nothing that loads, and nothing that leaves the document's own box: a fixed
// element could lie over the dashboard's buttons.
function dropBad(style) {
  for (const p of [...style]) if (!okValue(style.getPropertyValue(p))) style.removeProperty(p);
  if (/^(fixed|sticky|-webkit-sticky)$/.test(style.position)) style.removeProperty('position');
}
function styleInto(e, style) {
  if (typeof style === 'string') { e.style.cssText = style; dropBad(e.style); return; }
  for (const [k, v] of Object.entries(style)) {
    if (v == null || !okValue(String(v))) continue;
    if (k.startsWith('--')) e.style.setProperty(k, v); else if (k in e.style && k !== 'cssText') e.style[k] = v; else if (/^[a-z-]+$/.test(k)) e.style.setProperty(k, v);
  }
  dropBad(e.style);
}

// -> { h, css: string[], marks and ends: Map comment id -> element }
export function factory({ onPicture }) {
  const css = [], marks = new Map(), ends = new Map(), links = new WeakMap();
  function h(x) {
    if (x == null) return document.createTextNode('');
    if (typeof x === 'string' || typeof x === 'number') return document.createTextNode(symbols(String(x)));
    if (x instanceof Node) return x;
    const { tagName, className, style, children, ...props } = x;
    const ns = x.ns === XHTML ? null : x.ns;
    delete props.ns;
    if (tagName === '#fragment') { const f = document.createDocumentFragment(); (children || []).forEach((c) => f.append(h(c))); return f; }
    if (tagName === '#comment') { // where a reviewer's comment starts and ends
      const m = /^(start|end) of comment #([\w-]{1,20})/.exec((children && children[0]) || '');
      if (!m) return document.createComment('');
      const s = document.createElement('span');
      (m[1] === 'start' ? marks : ends).set(m[2], s);
      return s;
    }
    if (tagName === 'style') { css.push((children || []).join('')); return document.createComment(''); }
    if (/-comment-(ref|popover|author|date)$/.test(className || '')) return document.createComment(''); // shown in our own panel
    let tag = String(tagName), e;
    if (ns === NS.svg) e = SVG.has(tag) ? document.createElementNS(ns, tag) : document.createElementNS(ns, 'g');
    else if (ns === NS.math) {
      if (tag === 'ms') tag = 'mi';
      // The library puts whole expressions into <mn> and <mo>, which stacks their
      // parts; and an absent part must still hold its place in <munderover>.
      if ((tag === 'mn' || tag === 'mo') && (children || []).some((c) => c instanceof Element)) tag = 'mrow';
      if (children) x.children = children.map((c) => (c == null ? document.createElementNS(ns, 'mrow') : c));
      e = MATHML.test(tag) ? document.createElementNS(ns, tag) : document.createElementNS(ns, 'mrow');
    } else e = document.createElement(HTML.has(tag) ? tag : 'div');
    if (className) e.setAttribute('class', String(className));
    if (style) styleInto(e, style);
    if (props.id) e.id = `doc-${props.id}`;
    for (const k of PROPS) if (props[k] !== undefined) try { e[k] = props[k]; } catch (_) { /* wrong kind of element */ }
    if (tag === 'a' && !ns) return link(e, props, children);
    if (tag === 'img' && !ns) onPicture(e);
    (x.children || []).forEach((c) => e.append(h(c)));
    return e;
  }
  // docx-preview passes the raw target in `href`; the element keeps only a safe one.
  function link(e, props, children) {
    const raw = String(props.href || ''), hash = raw.startsWith('#') || !raw ? raw.slice(1) : '';
    const safe = safeHref(raw);
    if (hash) { e.setAttribute('href', '#'); links.set(e, { to: hash }); } else if (safe) { e.setAttribute('href', safe); e.rel = 'noopener noreferrer'; e.target = '_blank'; links.set(e, { href: safe }); } else if (raw) e.title = 'This link does not go to a web page';
    (children || []).forEach((c) => e.append(h(c)));
    return e;
  }
  return { h, css, marks, ends, links };
}

// Style text from the file -> one safe constructed sheet. Built sheets ignore
// @import; only plain rules are kept, and none that fetch or reach outside.
export function safeSheet(list) {
  const out = new CSSStyleSheet();
  const parts = [];
  for (const text of list) {
    const s = new CSSStyleSheet();
    try { s.replaceSync(symbols(text)); } catch (_) { continue; }
    for (const r of s.cssRules) {
      if (r.type !== 1 || /:host|::slotted/i.test(r.selectorText)) continue;
      if (!/docx/.test(r.selectorText)) continue; // the library's own rules all name their class
      dropBad(r.style);
      parts.push(r.cssText);
    }
  }
  out.replaceSync(parts.join('\n'));
  return out;
}

// Last look before the nodes go into the page: nothing that could run.
export function scrub(root) {
  for (const e of root.querySelectorAll('*')) {
    if (/^(script|iframe|object|embed|style|link|meta|base|form|input|button|template|animate|set|use)$/i.test(e.localName)) { e.remove(); continue; }
    for (const a of [...e.attributes]) if (/^on|^srcdoc$/i.test(a.name) || (/^(href|src|xlink:href|action|formaction)$/i.test(a.name) && !/^(blob:|https?:|mailto:|#)/i.test(a.value)) || (/src|href/.test(a.name) && e.localName !== 'a' && !/^blob:/.test(a.value))) e.removeAttribute(a.name);
  }
}

// Word marks the header row, bands and so on in each row; other programs leave
// that to the reader. The table's own classes say which parts are styled.
export function tableParts(table) {
  const rows = [...table.rows].filter((r) => r.closest('table') === table), t = table.classList;
  if (!rows.length || rows.some((r) => r.className)) return;
  const first = t.contains('first-row') ? 1 : 0;
  rows.forEach((r, i) => {
    if (first && !i) r.classList.add('first-row');
    else if (t.contains('last-row') && i === rows.length - 1) r.classList.add('last-row');
    else if (!t.contains('no-hband')) r.classList.add((i - first) % 2 ? 'even-row' : 'odd-row');
    const c = r.cells;
    if (!c.length || c[0].className) return;
    if (t.contains('first-col')) c[0].classList.add('first-col');
    if (t.contains('last-col')) c[c.length - 1].classList.add('last-col');
  });
}

// Tab stops, once the paragraphs are in the page at their real width: each tab
// becomes a box as wide as the way to its stop. Stops count from the text margin.
const pt = (v) => (parseFloat(v) || 0) * (96 / 72);
export function layoutTabs(tabs, defaultSize) {
  const step = pt(defaultSize) || 48;
  for (const { span } of tabs) Object.assign(span.style, { display: 'inline-block', width: '0px', textIndent: '0' });
  for (const { span, stops } of tabs) {
    const p = span.closest('p');
    if (!p || !p.isConnected) continue;
    const box = p.getBoundingClientRect(), cs = getComputedStyle(p);
    const zero = box.left - (parseFloat(cs.marginLeft) || 0);
    const left = span.getBoundingClientRect().left - zero;
    const list = (stops || []).filter((t) => t.style !== 'clear').map((t) => ({ pos: pt(t.position), leader: t.leader, style: t.style })).sort((a, b) => a.pos - b.pos);
    const t = list.find((x) => x.pos > left + 1) || { pos: (Math.floor((left + 1) / step) + 1) * step };
    let w = t.pos - left, after = 0;
    if (/^(right|end|center|decimal)$/.test(t.style || '')) {
      const r = document.createRange(), all = [...p.querySelectorAll('.docx-tab-stop')], next = all[all.indexOf(span) + 1];
      r.setStartAfter(span);
      if (next) r.setEndBefore(next); else r.setEnd(p, p.childNodes.length);
      after = r.getBoundingClientRect().width;
      w -= after * (t.style === 'center' ? 0.5 : 1);
    }
    w = Math.min(w, box.right - zero - left - after); // a stop in the right margin
    span.textContent = '';
    span.style.width = `${Math.max(2, w - 0.6)}px`;
    if (t.leader && t.leader !== 'none') span.style.borderBottom = `1px ${/dot/i.test(t.leader) ? 'dotted' : 'solid'} currentColor`;
  }
}
// List labels as wide as their hanging indent, so that the text lines up.
export function layoutLabels(root) {
  const seen = new Map();
  for (const p of root.querySelectorAll('p[class*="docx-num-"]')) {
    const k = p.className + p.style.textIndent;
    if (!seen.has(k)) { const i = parseFloat(getComputedStyle(p).textIndent); seen.set(k, i < 0 ? -i : 0); }
    if (seen.get(k)) p.style.setProperty('--dx-hang', `${seen.get(k)}px`);
  }
}
