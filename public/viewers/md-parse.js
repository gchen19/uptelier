// Markdown -> HTML text plus an outline. Pure, so it is unit tested; the result
// is NOT safe to insert: it goes through sanitize.js first (Markdown may contain
// any HTML). Code, maths and diagrams come out as inert elements with a data
// attribute that prose.js turns into the real thing afterwards.
import { Marked } from '../vendor/marked/marked.js';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function slugger() {
  const seen = new Map();
  return (text) => {
    const base = text.toLowerCase().trim().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\p{M}\- _]/gu, '').replace(/ /g, '-') || 'section';
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  };
}

// $…$ and $$…$$ with GitHub's rules, so that "$5 and $6" stays money.
const mathBlock = {
  name: 'mathBlock', level: 'block',
  // marked asks for each paragraph, with the whole rest of the file, only to end the
  // paragraph there: looking past its end makes a long file quadratic.
  start(s) {
    const stop = /\n[ \t]*\n/.exec(s), m = /\n {0,3}\$\$/.exec(stop ? s.slice(0, stop.index) : s);
    return m ? m.index + 1 : undefined; // s begins inside a line, at its second character
  },
  tokenizer(s) { const m = /^ {0,3}\$\$([\s\S]{1,8000}?)\$\$[ \t]*(?:\n|$)/.exec(s); return m ? { type: 'mathBlock', raw: m[0], text: m[1].trim() } : undefined; },
  renderer: (t) => `<div data-math="block">${esc(t.text)}</div>\n`,
};
const mathInline = {
  name: 'mathInline', level: 'inline',
  start: (s) => { const i = s.indexOf('$'); return i < 0 ? undefined : i; },
  tokenizer(s) {
    const m = /^\$\$([^$\n]{1,2000})\$\$/.exec(s) || /^\$`([^`\n]{1,2000})`\$/.exec(s) || /^\$(?=[^\s$])((?:\\.|[^\\$\n]){1,2000}?)(?<=[^\s\\])\$(?![\d\w])/.exec(s);
    return m ? { type: 'mathInline', raw: m[0], text: m[1] } : undefined;
  },
  renderer: (t) => `<span data-math="inline">${esc(t.text)}</span>`,
};

// A long document in pieces that can each be made safe and built by themselves, with
// the page breathing in between. HTML that opens in one block and closes in a later
// one (<details> around Markdown) stays in one piece.
const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr|p|li)$/i;
function pieces(tokens) {
  const out = [];
  let from = 0, size = 0, depth = 0;
  tokens.forEach((t, i) => {
    size += t.raw.length;
    if (t.type === 'html') for (const m of t.raw.matchAll(/<(\/?)([a-z][\w-]*)[^<>]*?(\/?)>/gi)) if (!VOID.test(m[2]) && !m[3]) depth = Math.max(0, depth + (m[1] ? -1 : 1));
    if (size > 40000 && !depth) { out.push(tokens.slice(from, i + 1)); from = i + 1; size = 0; }
  });
  if (from < tokens.length) out.push(tokens.slice(from));
  return out;
}

const ALERT = { NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Important', WARNING: 'Warning', CAUTION: 'Caution' };

export function parseMarkdown(src, { math = true } = {}) {
  src = String(src).replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  let front = '';
  const fm = /^---\n([\s\S]{0,20000}?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(src);
  if (fm && /^[\w"'-]+\s*:/m.test(fm[1])) { front = fm[1]; src = src.slice(fm[0].length); }
  const outline = [];
  const slug = slugger();
  // Footnotes: collected from "[^id]: text" lines, numbered by first use.
  const notes = new Map(), order = [];
  const fenced = /^( {0,3})(`{3,}|~{3,})/;
  let open = null;
  src = src.split('\n').filter((l) => {
    const f = fenced.exec(l);
    if (f) { if (!open) open = f[2]; else if (l.trim().startsWith(open)) open = null; return true; }
    const m = !open && /^ {0,3}\[\^([^\]\s]{1,80})\]:[ \t]*(.*)$/.exec(l);
    if (m) { notes.set(m[1], m[2]); return false; }
    return true;
  }).join('\n');
  const footnote = {
    name: 'footnote', level: 'inline',
    start: (s) => { const i = s.indexOf('[^'); return i < 0 ? undefined : i; },
    tokenizer(s) { const m = /^\[\^([^\]\s]{1,80})\]/.exec(s); if (!m || !notes.has(m[1])) return undefined; return { type: 'footnote', raw: m[0], id: m[1] }; },
    renderer(t) { let i = order.indexOf(t.id); if (i < 0) i = order.push(t.id) - 1; return `<sup><a href="#fn-${i + 1}" id="fnref-${i + 1}">${i + 1}</a></sup>`; },
  };
  const marked = new Marked({ gfm: true, breaks: false });
  marked.use({
    extensions: [...(math ? [mathBlock, mathInline] : []), footnote],
    renderer: {
      code({ text, lang }) {
        const l = (lang || '').trim().split(/\s+/)[0].toLowerCase().slice(0, 40);
        if (l === 'math' && math) return `<div data-math="block">${esc(text)}</div>\n`;
        return `<pre data-lang="${esc(l)}"><code>${esc(text)}\n</code></pre>\n`;
      },
      heading({ tokens, depth, text }) {
        const html = this.parser.parseInline(tokens);
        const plain = html.replace(/<[^>]+>|&(amp|lt|gt|quot|#39);/g, (_, e) => (e ? ENTITIES[e] : ''));
        const id = slug(plain || text);
        outline.push({ depth, text: plain, id });
        return `<h${depth} id="${esc(id)}">${html}</h${depth}>\n`;
      },
      blockquote({ tokens }) {
        const html = this.parser.parse(tokens);
        const m = /^\s*<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:<br>|\s)*/i.exec(html);
        if (!m) return `<blockquote>${html}</blockquote>\n`;
        const k = m[1].toUpperCase();
        return `<div class="md-alert md-${k.toLowerCase()}"><p class="md-alert-title">${ALERT[k]}</p><p>${html.slice(m[0].length)}</div>\n`;
      },
    },
  });
  const parts = pieces(marked.lexer(src)).map((t) => marked.parser(t));
  if (order.length) parts.push( `<section class="md-notes"><ol>${order.map((id, i) => `<li id="fn-${i + 1}">${marked.parseInline(notes.get(id))} <a href="#fnref-${i + 1}" aria-label="Back to text">↩</a></li>`).join('')}</ol></section>`);
  return { html: parts.join(''), parts, outline, front };
}
