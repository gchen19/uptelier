// Chat view (#144): render a terminal's buffer as reflowing DOM text, so a
// phone gets native inertial scroll, free font size, and real text selection
// instead of a fixed character grid.
//
// Source of truth is the browser's own xterm instance (on the upteld engine it
// holds the full history -- localScrollback, #134), read through the public
// buffer API, so this needs no server support and works the same against
// @xterm/headless in tests.
//
// Model:
//   - A *logical line* is a buffer row plus the soft-wrapped rows that follow
//     it (IBufferLine.isWrapped). It renders as one block that the browser
//     re-wraps at the phone's width, so the terminal's column count no longer
//     dictates layout.
//   - Rows above the screen (normal buffer, < baseY) are history: immutable
//     until trimmed off the top, so they are appended to the DOM once
//     ("frozen") and never re-rendered.
//   - The screen region is live: re-rendered on each update. In the alternate
//     buffer (full-screen apps) it is the alt screen, shown below the normal
//     history.
//   - An xterm marker sits at the frozen boundary. Trimming moves it up (we
//     drop the same rows from the top of the DOM); a clear disposes it (we
//     start over).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.UptelChat = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const ANSI_KEYS = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta',
    'brightCyan', 'brightWhite'];
  const ANSI_FALLBACK = ['#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd',
    '#e5e5e5', '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff'];

  // The xterm 256-colour palette: 16 themed ANSI colours, a 6x6x6 cube, and a
  // 24-step grey ramp.
  function buildPalette(theme) {
    const t = theme || {};
    const p = ANSI_KEYS.map((k, i) => t[k] || ANSI_FALLBACK[i]);
    const lv = [0, 95, 135, 175, 215, 255];
    for (let r = 0; r < 6; r++) {
      for (let g = 0; g < 6; g++) {
        for (let b = 0; b < 6; b++) p.push(rgbHex(lv[r], lv[g], lv[b]));
      }
    }
    for (let i = 0; i < 24; i++) { const v = 8 + i * 10; p.push(rgbHex(v, v, v)); }
    return p;
  }
  function rgbHex(r, g, b) {
    return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
  }

  // CSS colour for a cell's fg or bg, or null for the terminal default.
  function cellColor(cell, which, palette) {
    if (which === 'fg') {
      if (cell.isFgDefault()) return null;
      const v = cell.getFgColor();
      if (cell.isFgRGB()) return rgbHex((v >> 16) & 255, (v >> 8) & 255, v & 255);
      return palette[v] || null;
    }
    if (cell.isBgDefault()) return null;
    const v = cell.getBgColor();
    if (cell.isBgRGB()) return rgbHex((v >> 16) & 255, (v >> 8) & 255, v & 255);
    return palette[v] || null;
  }

  // Inline style for one cell, '' for a plain cell. Runs of cells with the
  // same style become one <span>.
  function cellStyle(cell, palette, theme) {
    let fg = cellColor(cell, 'fg', palette);
    let bg = cellColor(cell, 'bg', palette);
    // Bold ANSI 0-7 render bright in most terminals; match that.
    if (fg && cell.isBold() && cell.isFgPalette() && cell.getFgColor() < 8) fg = palette[cell.getFgColor() + 8];
    if (cell.isInverse()) {
      const f = fg || (theme && theme.foreground) || 'currentColor';
      const b = bg || (theme && theme.background) || '#000';
      fg = b; bg = f;
    }
    let s = '';
    if (fg) s += `color:${fg};`;
    if (bg) s += `background:${bg};`;
    if (cell.isBold()) s += 'font-weight:600;';
    if (cell.isItalic()) s += 'font-style:italic;';
    if (cell.isDim()) s += 'opacity:.6;';
    const deco = (cell.isUnderline() ? 'underline ' : '') + (cell.isStrikethrough() ? 'line-through' : '');
    if (deco) s += `text-decoration:${deco.trim()};`;
    if (cell.isInvisible()) s += 'visibility:hidden;';
    return s;
  }

  function isBlankCell(cell) {
    const ch = cell.getChars();
    return (ch === '' || ch === ' ') && cell.isBgDefault() && !cell.isInverse();
  }

  // HTML for buffer rows [start, end) treated as one logical line. Interior
  // rows (wrapped onward) contribute every cell; the last row is trimmed of
  // trailing blanks so a short line doesn't carry the terminal's width.
  // ---- File references (#144) ---------------------------------------------
  // Paths an agent or a command prints ("src/app.ts:42", "hw/cad/exports/",
  // "/abs/board.kicad_pcb", "~/x/part.stl", "bracket.step") become tappable;
  // the server says which exist (lib/file-refs.js) and the matching viewer
  // opens. So what is found here is a list of candidates: it may be generous,
  // as the ones that lead nowhere stay plain text, but it must be short, and a
  // piece of a name is never one ("d.kicad_pcb" out of "päd.kicad_pcb").
  //
  // A name without a "/" needs an extension that something here opens, or
  // every "e.g." and "example.com" would be asked for. A line or range can
  // follow: "a.ts:12", "a.ts:12:4", "a.ts:12-30", "a.ts#L12-L30". Windows
  // paths count too ("C:\proj\a.ts", "src\a.ts"), and file:// addresses.
  //
  // The extensions of lib/viewer-types.js and lib/filebrowser.js, checked
  // against them by lib/links.test.js: a new viewer without its extension
  // here fails that test. Left out are the ones that are as often a part of a
  // product's name ("Node.js", "ASP.NET"): such a file needs a "/" or quotes.
  const LINK_EXT = new Set(('png jpg jpeg webp gif bmp avif heic heif svg pdf '
    + 'stl obj ply 3mf glb gltf step stp iges igs brep brp fcstd dxf scad mtl gcode gco nc ngc tap cnc '
    + 'kicad_pcb kicad_sch kicad_pro kicad_mod kicad_sym kicad_prl kicad_dru kicad_wks sch pro brd '
    + 'gbr ger gtl gbl gts gbs gto gbo gtp gbp gko gm1 gm2 gm3 gta g1 g2 g3 g4 g5 g6 g7 g8 drl xln exc art pho gdo cmp stc sts plc drd zip '
    + 'gds gdsii gds2 oas oasis lef def lyrdb vcd fst yosys floorplan s1p s2p s3p s4p raw rpt twr par vds vdi summary '
    + 'pptx docx csv tsv xlsx md markdown ipynb mp4 m4v webm mov mp3 wav ogg m4a flac '
    + 'txt rst log json jsonc ndjson mjs cjs ts tsx jsx css scss less html htm xml vue svelte '
    + 'py rb go rs c h cc cpp hpp cxx java kt swift sh bash zsh fish ps1 bat '
    + 'yaml yml toml ini cfg conf properties sql graphql proto diff patch').split(' '));
  const MAX_TEXT = 20000;   // of one line; a longer one is data, not prose
  const MAX_HITS = 300;
  const MAX_PATH = 1024;
  const LINE_REF = /(?::\d{1,9}(?:[-–]\d{1,9}|:\d{1,9})?|#L\d{1,9}(?:-L?\d{1,9})?)$/;
  // What ends a word: white space, quotes, brackets of prose in any script,
  // and characters no name has. The marks that turn text around or are not
  // seen end it too: a name with those is made to look like another one.
  const STOP = '\\s\\x00-\\x1f\\x7f"\'`<>|*?\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u2018-\u201f\u2039\u203a\u00ab\u00bb'
    + '\u3000-\u3002\u3008-\u3011\uff08\uff09\uff0c\uff1a\uff1b\u2190-\u21ff\u2500-\u259f\u2026';
  const WORD_RE = new RegExp(`(?:[^${STOP}]|(?<=\\p{L})['\u2019](?=\\p{L}))+`, 'gu'); // "Bob's part.step"
  const LETTER = /[\p{L}\p{N}]/u;

  const extOf = (p) => { const m = /[^\\/]\.([A-Za-z0-9_]{1,12})$/.exec(p); return m ? m[1].toLowerCase() : ''; };
  // Is `s` written like a path? s: one word, or what stood in quotes.
  function looksLikePath(s) {
    const p = s.replace(LINE_REF, '');
    if (!p || s.length > MAX_PATH || !LETTER.test(p)) return false;
    if (/^file:/i.test(p)) return /^file:\/\/(?:[^/\\]*\/[^/]|\/?[a-z]:\\[^\\])/i.test(p);
    if (/^[A-Za-z]:/.test(p) ? !/^[A-Za-z]:[\\/][^:]*$/.test(p) : p.includes(':')) return false;
    if (/\/\/|\$|^-/.test(p)) return false;
    if (!/[\\/]/.test(p)) return LINK_EXT.has(extOf(p));
    if (/^[\d.,/\\-]+$/.test(p)) return false; // 12/24/2026, 1/2
    // "n/a", "w/o" and "I/O" are words.
    return p.length > 3 || /^[.~]/.test(p) || /[\\/]$/.test(p);
  }
  // The end of a sentence and a bracket around the word are not the name's.
  // -> [from, to] in s
  function trimWord(s, from, to) {
    const count = (ch) => { let n = 0; for (let i = from; i < to; i++) if (s[i] === ch) n++; return n; };
    const pairs = { ')': '(', ']': '[', '}': '{' };
    // "(cad/a.stl)" as a whole, not "(a)/(b)".
    const around = (a, z) => {
      if (pairs[z] !== a || to - from > MAX_PATH) return false;
      let deep = 0;
      for (let i = from; i < to - 1; i++) if (s[i] === a) deep++; else if (s[i] === z && --deep === 0) return false;
      return deep === 1;
    };
    for (let n = 0; n < 40 && from < to; n++) {
      const a = s[from], z = s[to - 1];
      if (pairs[z] ? count(z) > count(pairs[z]) : /[,;:!]/.test(z) || (z === '.' && !/^\.{1,2}$|[\\/]\.{1,2}$/.test(s.slice(from, to)))) to--;
      else if ('([{'.includes(a) && count(a) > count({ '(': ')', '[': ']', '{': '}' }[a])) from++;
      else if (/[,;=!]/.test(a)) from++;
      else if (around(a, z)) { from++; to--; }
      else if (a === '_' && z === '_' && to - from > 2) { from++; to--; } else break; // _emphasis_
    }
    return [from, to];
  }
  // The paths in one word of the text, [from, to) of it.
  function wordPaths(text, from, to, out) {
    [from, to] = trimWord(text, from, to);
    let w = text.slice(from, to);
    if (w.length < 2 || w.length > MAX_PATH * 2 || !/[.\\/]/.test(w)) return;
    const link = w.lastIndexOf('](');
    if (link >= 0) { // Markdown on the screen of an agent that doesn't draw it
      const at = trimWord(text, from + link + 2, to);
      [from, to] = at;
      w = text.slice(from, to);
    }
    const lead = leadOf(w); // before the ":" is looked at, which a label has too
    if (lead) {
      [from, to] = trimWord(text, from + lead, to);
      w = text.slice(from, to);
    }
    // "src/a.ts:12:const x" is what grep prints: the name and its line.
    const colon = /^((?:[A-Za-z]:(?=[\\/]))?[^:]*(?::\d{1,9}(?:[-–]\d{1,9}|:\d{1,9})?(?=:|$))?)(?::|$)/.exec(w);
    if (colon && !/^file:/i.test(w) && colon[1] !== w) { to = from + colon[1].length; w = colon[1]; }
    if (/^file:/i.test(w) || /:\/\//.test(w)) { if (looksLikePath(w)) out.push({ from, to, path: w }); return; }
    // "main.c(12,5)": where a compiler of Microsoft's, or TypeScript's, points.
    const pos = /^([^()]*\.[A-Za-z]\w{0,11})\((\d{1,9})(?:,\d{1,9}){0,3}\)$/.exec(w);
    if (pos && looksLikePath(pos[1])) { out.push({ from, to, path: `${pos[1]}:${pos[2]}` }); return; }
    if (!/[,;=@]/.test(w)) { wordPath(text, from, to, out); return; }
    // "--out=exports/a.stl", "a.stl,b.stl", "@src/a.ts" (a mention). The whole
    // word may be a name as well; findLonger has it, and it goes first.
    let at = from;
    for (const part of w.split(/([,;=]|^@)/)) {
      wordPath(text, at, at + part.length, out);
      at += part.length;
    }
  }
  // What stands in front of a name without a space: "Update(src/a.ts)" as
  // Claude Code prints its tools, "Output:out/a.stl", "✅part.step". A small
  // word before the ":" may be another machine ("pi:out/a.stl"), so those are
  // only the usual ones. -> how long it is
  const LEAD = /^(?:(?:\p{Extended_Pictographic}[\ufe0e\ufe0f\u{1f3fb}-\u{1f3ff}]*)+|[\p{L}_][\p{L}\p{N}_-]{0,60}\((?=[^()]*\)?$)|(?:\p{Lu}\p{L}{1,30}|file|path|folder|dir|directory|output|out|input|in|source|src|target|saved|wrote|created|updated|see):(?=[^:\s]))/u;
  const leadOf = (w) => { const m = LEAD.exec(w); return m && !w.startsWith('//', m[0].length) ? m[0].length : 0; };
  // Japanese and Chinese have no spaces: "exports/に保存", "plate.stepを開く",
  // "保存到exports/a.stl". A name ends where its ending does, or its last "/"
  // before a particle.
  const CJK_END = /^(.*?\.([A-Za-z]\w{0,11})(?::\d{1,9}){0,2})(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/u;
  const CJK_DIR = /^(.*[\\/])(?=\p{Script=Hiragana})/u;
  const CJK_LEAD = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]*[\p{Script=Hiragana}到在至为見见](?=[A-Za-z0-9_.~/])/u;
  // One name, without what is glued to it. Where the whole is a name after all,
  // findLonger has it, and it goes first.
  function wordPath(text, from, to, out) {
    for (let n = 0; n < 4; n++) {
      [from, to] = trimWord(text, from, to);
      const w = text.slice(from, to);
      let cut = leadOf(w);
      if (!cut && /[^\x00-\x7f]/.test(w)) { const m = CJK_LEAD.exec(w); cut = m ? m[0].length : 0; }
      if (!cut || cut >= w.length) break;
      from += cut;
    }
    let w = text.slice(from, to);
    if (/['\u2019]s$/.test(w)) { to -= 2; w = w.slice(0, -2); } // "plate.step's holes"
    if (/[^\x00-\x7f]/.test(w)) {
      let m = CJK_END.exec(w);
      if (!m || !LINK_EXT.has(m[2].toLowerCase())) m = CJK_DIR.exec(w);
      if (m) { to = from + m[1].length; w = m[1]; }
    }
    if (from >= to || !looksLikePath(w)) return;
    // "…/cad/plate.step": shortened by who wrote it.
    if (w[0] === '/' && text[from - 1] === '\u2026') { from--; w = `\u2026${w}`; }
    out.push({ from, to, path: w });
  }
  function findPaths(text) {
    const out = [];
    text = String(text).slice(0, MAX_TEXT);
    if (!/[.\\/]/.test(text)) return out;
    WORD_RE.lastIndex = 0;
    for (let m; out.length < MAX_HITS && (m = WORD_RE.exec(text));) wordPaths(text, m.index, m.index + m[0].length, out);
    // In a diff the names have "a/" and "b/" in front.
    if (/^\W{0,6}(?:diff --git |--- |\+\+\+ )/.test(text)) for (const x of out) if (/^[abciow]\/./.test(x.path)) { x.from += 2; x.path = x.path.slice(2); }
    return out;
  }

  // Names with spaces, and others that the words above cut in two: "cad/bracket
  // v2.step" in quotes or without, "cad/my\ part.step" as a shell writes it,
  // "a,b.step". Longest first; whoever uses this takes the longest that exists
  // and drops the shorter links in it. Few, as each is asked for.
  const MAX_LONGER = 40;
  const WORDS_BACK = 4;
  const QUOTES = { '"': '"', "'": "'", '`': '`', '\u201c': '\u201d', '\u2018': '\u2019', '\u00ab': '\u00bb', '\u201e': '\u201c' };
  //
  // Also folders called by a bare word where the text says it is one: "the
  // exports folder", "cd exports".
  const FOLDER_WORD = /([^\s"'`<>|*?()[\]{},;:!]{2,100}) {1,3}(?:sub)?(?:folder|directory|dir)\b|(?<=\b(?:folder|directory) {1,3}(?:called |named )?)([^\s"'`<>|*?()[\]{},;:!]{2,100})|(?:^|[\s&;(])(?:cd|mkdir(?: -p)?) {1,3}([^\s"'`<>|*?()[\]{},;:!&-][^\s"'`<>|*?()[\]{},;:!&]{1,100})|^[ \t\u23bf]*d[rwxsStT-]{9}.{1,200}\d(?::\d\d|\d{3}) {1,3}([^\s"'`<>|*?()[\]{},;:!](?:[^\t\n"'`<>|*?()[\]{},;:!]{0,98}[^\s"'`<>|*?()[\]{},;:!])?)[ \t]*$/gimu;
  const NO_FOLDER = /^(?:the|this|that|an?|same|new|each|every|any|all|which|what|its?|your|my|our|their|current|working|parent|home|root|project|empty|whole|existing|default|own|other|first|last|is|was|are|and|or|with|for|in|to|of|on|at|as|has|contains?)$/i;
  function findLonger(text, most = MAX_LONGER) {
    text = String(text).slice(0, MAX_TEXT);
    const out = [];
    if (!/[ .\\/,;=@(:\u0080-\uffff]/.test(text)) return out;
    const add = (from, to, path) => {
      if (out.length < most && path.length <= 300 && !out.some((x) => x.from === from && x.to === to)) out.push({ from, to, path });
    };
    FOLDER_WORD.lastIndex = 0;
    for (let m, n = 0; n < 20 && (m = FOLDER_WORD.exec(text)); n++) {
      const w = m[1] || m[2] || m[3] || m[4];
      const at = m.index + (m[1] ? m[0].indexOf(w) : m[0].lastIndexOf(w));
      const [f, t] = trimWord(text, at, at + w.length);
      const name = text.slice(f, t);
      if (name.length > 1 && LETTER.test(name) && !NO_FOLDER.test(name) && !/[\\/$]/.test(name)) add(f, t, name);
    }
    if (!/[.\\/]/.test(text)) return out;
    // In quotes: what is in them, if it could be one name.
    for (let i = 0, looks = 0; i < text.length && looks < 100; i++) {
      const close = QUOTES[text[i]];
      if (!close || (i && LETTER.test(text[i - 1]))) continue; // the ' of "don't"
      looks++;
      const end = text.slice(i + 1, i + 302).indexOf(close);
      if (end < 1) continue;
      const s = text.substr(i + 1, end);
      if (/\s/.test(s) && !/^\s|\s$|\n/.test(s) && looksLikePath(s) && /[\\/]|\.[A-Za-z]\w{0,11}(?::[\d-]+)?$/.test(s)) add(i + 1, i + 1 + end, s);
      i += end; // the closing one opens nothing
    }
    // Words with one space between them, back from one that has an extension or
    // a "/": "bracket v2.step", "My Parts/plate.step", "old parts/".
    const words = [];
    WORD_RE.lastIndex = 0;
    for (let m; words.length < 2000 && (m = WORD_RE.exec(text));) words.push([m.index, m.index + m[0].length]);
    for (let k = 0; k < words.length && out.length < most; k++) {
      const [f, t] = words[k];
      const w = text.slice(f, t);
      const split = /[,;=@]/.test(w);
      if (!split && !/[\\/]|\.[A-Za-z0-9]/.test(w)) continue;
      const [f1, end] = trimWord(text, f, t);
      const whole = text.slice(f, end);
      const name = text.slice(f1, end);
      // The word as it is, where something of it was taken for no part of it.
      if (looksLikePath(name) && (split || leadOf(name) || /[^\x00-\x7f]/.test(name))) add(f1, end, name);
      if (/:\/\//.test(whole)) continue;
      // Forward from a "/" to a word or two: "hw/new parts" at the end of a
      // sentence, a folder without its slash.
      const ends = [end];
      if (/[\\/]/.test(whole) && !extOf(whole.replace(LINE_REF, '')) && end === t) {
        for (let n = k + 1; n < words.length && n <= k + 2 && words[n][0] === words[n - 1][1] + 1 && text[words[n][0] - 1] === ' '; n++) {
          const e = trimWord(text, words[n][0], words[n][1])[1];
          ends.push(e);
          if (e !== words[n][1]) break;
        }
      }
      let start = f;
      for (let back = 0; back <= WORDS_BACK; back++) {
        for (const e of ends) {
          const [a] = trimWord(text, start, e);
          const raw = text.slice(a, e);
          if (!/ /.test(raw)) continue;
          const plain = raw.replace(/\\ /g, ' ');
          if (looksLikePath(plain)) add(a, e, plain);
          const lead = leadOf(raw); // "Update(bracket v2.step)"
          if (lead && / /.test(raw.slice(lead).trim()) && looksLikePath(raw.slice(lead))) add(a + lead, e, raw.slice(lead).replace(/\\ /g, ' '));
        }
        const p = words[k - back - 1];
        // Nothing comes before "/", "~/", "../" or "C:\\".
        if (!p || /^[([{]?(?:[\\/]|~[\\/]|\.{1,2}[\\/]|[A-Za-z]:[\\/])/.test(text.substr(start, 4)) || p[1] !== start - 1 || text[p[1]] !== ' ' || /[,;:!?.]$/.test(text.slice(p[0], p[1]))) break;
        start = p[0];
      }
    }
    return out.sort((a, b) => (b.to - b.from) - (a.to - a.from) || a.from - b.from);
  }

  // Where a Markdown link leads if not to the web: "cad/bracket.step",
  // "<my part.step>", "my%20part.step", "a.ts#L12", "file:///abs/b.stl".
  // -> a path to ask for, or ''.
  function linkTarget(raw) {
    let t = String(raw).trim();
    if (t.length > MAX_PATH + 1000) return ''; // a path and a title; no longer, as the next lines go back and forth in it
    if (/^<.*>$/.test(t)) t = t.slice(1, -1);
    else t = t.replace(/(?<!\s)\s+(?:"[^"]*"|'[^']*'|\([^)]*\))$/, '');
    if (!t || t.length > MAX_PATH || t[0] === '#' || /[\x00-\x1f\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(t)) return '';
    if (/^file:/i.test(t)) return looksLikePath(t) ? t : '';
    if (/^[A-Za-z][A-Za-z0-9+.-]+:(?!\d)/.test(t) || t.startsWith('//')) return ''; // another scheme
    if (!/#L\d/.test(t)) t = t.replace(/#.*$/, '');
    try { t = decodeURIComponent(t); } catch (_) { /* a % of its own */ }
    return t && !/[\x00-\x1f]/.test(t) && LETTER.test(t) && !/^[a-z]{2,}:(?!\d)/i.test(t) ? t : '';
  }
  // Web links: http(s) URLs, trailing punctuation left out ("see
  // https://x.dev/a." links https://x.dev/a). A markdown link's target is
  // handled by the markdown renderer, not here; its label ends before "](".
  const URL_RE = /(?<!\]\()\bhttps?:\/\/(?:[^\s<>"'`\]]|\](?!\())+/g;
  const MAX_URL = 2048;
  // How much of `raw`, which starts as a web address, is the address. `before`:
  // the text in front of it. A ")" that closes "(see https://x/a_(b))" belongs
  // to the text, a "_" or "*" may be emphasis. But a "_" at the end of a query
  // is the end of a random value (one sign-in in 64 has a state like that)
  // unless a "_" was opened in front.
  function urlEnd(raw, before) {
    let open = 0, close = 0, to = raw.length;
    for (const ch of raw) if (ch === '(') open++; else if (ch === ')') close++;
    const query = raw.indexOf('?') >= 0 && !/(?:^|[\s(*])_(?=\S|$)/.test(before.slice(-200));
    for (; to > 0; to--) {
      const z = raw[to - 1];
      if (z === ')' && close > open) close--;
      else if (!/[.,;:!?\]}*_]/.test(z) || (z === '_' && query)) break;
    }
    return to;
  }
  function findUrls(text) {
    const out = [];
    const re = new RegExp(URL_RE.source, 'g');
    text = String(text).slice(0, MAX_TEXT);
    let m;
    while (out.length < MAX_HITS && (m = re.exec(text))) {
      const n = urlEnd(m[0], text.slice(Math.max(0, m.index - 200), m.index));
      if (n > MAX_URL || /^https?:\/*$/.test(m[0].slice(0, n))) continue;
      out.push({ from: m.index, to: m.index + n, url: m[0].slice(0, n) });
    }
    return out;
  }
  // URLs and paths, in order, never overlapping (a URL wins).
  function findLinks(text) {
    const urls = findUrls(text);
    const paths = findPaths(text).filter((p) => !urls.some((u) => p.from < u.to && p.to > u.from));
    return urls.concat(paths).sort((a, b) => a.from - b.from);
  }
  const IN_NAME = /[\p{L}\p{N}\p{M}_@.+/\\~:%#&()-]/u;
  const HEAD_RE = /^(\s*)([\p{L}\p{N}\p{M}_@.+/\\~%#&()-]+(?::\d+(?:[-–]\d+|:\d+)?)?)/u;
  const MAX_JOIN = 12; // rows of a phone that one path may take
  // How many cells a text takes on the screen: Japanese and emoji take two.
  const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f900}-\u{1faff}\u{20000}-\u{3fffd}]/u;
  function cellsOf(t) {
    // eslint-disable-next-line no-control-regex
    if (/^[\x00-\u02ff\u2000-\u25ff]*$/.test(t)) return t.length;
    let n = 0;
    for (const ch of t) n += /[\p{Mn}\u200b-\u200d\ufe0e\ufe0f]/u.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1;
    return n;
  }
  // Does this line run to the screen's edge? Only then was it wrapped by the
  // app. A logical line spans several rows when the terminal wrapped it: its
  // last row is what counts.
  const atEdge = (line, cols) => { const c = cellsOf(line) % cols; return !!line && (c === 0 || c >= cols - 2); };

  // ---- A web address over several rows (#195) ------------------------------
  // A sign-in address takes 8 to 13 rows of a phone. As the terminal prints it,
  // its rows are one logical line; after scrolling back in tmux, or where the
  // program broke it by itself, each row is a line of its own. Only their shape
  // tells then that they belong together: the row is full, the next begins at
  // the same indent (or the margin, or under the text behind a bullet) with
  // characters of an address, and every row but the last is equally wide.
  //
  // What stays open, and which way it goes:
  // - The last piece, alone in its row: part of the address ("S256"), unless it
  //   is an ordinary word ("Then", "done", "Password:"), a prompt, a bullet, a
  //   path or another address. So a lone "details" under an address that ends
  //   exactly at the edge is taken for its end; an address whose last piece
  //   happens to be "Then" is cut.
  // - A piece with more text behind it: part of the address after two full rows,
  //   again unless it looks like the start of a sentence. After a single full
  //   row it has to look like an address itself ("g/path.html now").
  // - "/x/y" or "src/a.ts" under an address is a path, unless a query or a full
  //   row says otherwise; "g/a.step" may be either and goes to the address, but
  //   to the file once the address has a "?".
  // - "https://" goes on only from a parameter that has no value yet ("?next=").
  //   Its own row is still the link that it reads as: somebody who taps
  //   "https://github.com/login" must not end up on the site of the row above.
  // - The host is never made of two rows. "https://login.mic" over
  //   "soft.com/x" looks the same as "https://good.example" over what somebody
  //   else printed. Where the host ends with the row and the next one could go
  //   on with it, there is no link: neither half of a host nor a new one.
  // - Without an end within MAX_URL or MAX_URL_ROWS there is no link either.
  const MAX_URL_ROWS = 72;
  // Scheme and host. More slashes than two change nothing for a browser:
  // "https:///github.com" is github.com, not a path on nothing.
  const TO_HOST = /^https?:\/\/[/\\]*[^/\\?#]*/i;
  const BULLET = /^\s*(?:[-*+\u2022\u25cf\u25e6\u25aa\u23fa\u23bf\u2514]|\d{1,3}[.)])\s+/;
  const URL_PIECE = /[A-Za-z0-9._~:/?#[\]@!$&()*+,;=%-]+/y; // what RFC 3986 allows, less the '
  const QUERY = /[?&][\w.~%[\]-]*=|%[0-9A-Fa-f]{2}/;
  // Words that start a line of their own. Three random letters are a word like
  // "Jiw" too often to go by the capital alone; that takes four, and a vowel.
  const COMMON_WORD = /^(?:then|next|now|done|ok(?:ay)?|yes|no|and|or|to|in|on|at|of|for|with|the|an|this|that|it|is|if|when|you|your|we|open|paste|press|enter|type|copy|click|tap|key|new|run|try|visit|go|see|use|wait|waiting|please|after|once|which|where|from|will|exit|quit|ps)$/i;
  const CAPITAL = /^[A-Z][a-z]{2,}$/;
  const SYSTEM_DIR = /^\/(?:home|Users|usr|tmp|etc|var|opt|root|mnt|media|dev|srv|proc|private|Volumes|workspaces?)\//;
  const PROJECT_DIR = /^(?:src|lib|docs?|public|tests?|e2e|scripts|bin|dist|build|out|apps?|packages|node_modules|include|assets|exports|hw|cad|pcb|fw|\.github)\//;
  const STAMP = /^\[?(?:\d{4}-\d\d-\d\d(?:T[\d:.]{5,15}(?:Z|[+-][\d:]{4,5})?)?|\d\d?:\d\d(?::\d\d)?(?:[.,]\d{1,9})?|\d\d?\/\d\d?\/\d\d(?:\d\d)?)\]?$/;

  // Is this first word of a row the start of something else? t: the word,
  // rest: what stands behind it, full: it fills a row as wide as the first.
  // so: the address up to here
  function startsOther(t, rest, full, so) {
    const value = /[?&][^=&?]*=$/.test(so.slice(-200)); // a parameter wants its value
    if (/^[^\w%=&]{0,3}(?:https?|file|ftps?|wss?|ssh|git):\/\//i.test(t)) return !(value && /^\w/.test(t));
    if (/^(?:~|\.{1,2})\//.test(t) && !value) return true;
    if (/^\//.test(t) && !QUERY.test(t) && !value && !/#$|https?:\/?$/.test(so.slice(-8))) return !full || SYSTEM_DIR.test(t);
    if (/\.[A-Za-z]\w{0,11}:\d{1,9}(?::\d{1,9})?:?$/.test(t.slice(-40))) return true; // "src/a.ts:12"
    if (!QUERY.test(t)) {
      if (PROJECT_DIR.test(t) && !/\/(?:blob|tree|raw|edit|blame|src|main|master)\//.test(so)) return true;
      if (so.indexOf('?') >= 0 && /\//.test(t) && LINK_EXT.has(extOf(t.slice(-200)))) return true;
    }
    if (full) return false;
    if (/[$#%>]$/.test(t)) return true; // "sh-5.2$", "me@pi:/#"
    if (/^[A-Za-z]{2,40}(?:[:!]|\.{2,3})$/.test(t)) return true; // "Password:", "Waiting..."
    if (!rest) return false;
    return /^\s\s/.test(rest) // a table
      || (t.length < 100 && /^\[?[\w.-]+@[\w.-]+/.test(t)) // "me@pi ~ % ls"
      || /^[([][\w.-]{1,20}[)\]]$/.test(t) || /^\(?[A-Za-z0-9]{1,3}[.)]$/.test(t) // "(venv)", "[x]", "2)"
      || STAMP.test(t.slice(0, 40)) || /^[A-Z][A-Z0-9_]{1,40}=/.test(t);
  }
  // Does the address `so` go on with t? rows: how many it has already.
  function goesOn(so, t, rest, full, rows, before) {
    const end = so.slice(-200);
    if (/%[0-9A-Fa-f]?$/.test(end)) return /^%[0-9A-Fa-f]{2}/.test(/%[0-9A-Fa-f]?$/.exec(end)[0] + t.slice(0, 2));
    if (!/[A-Za-z0-9]/.test(t)) return !rest && (/^={1,2}$/.test(t) || (rows > 1 && /^[-_/&]$/.test(t))); // "=====" is a line
    if (startsOther(t, rest, full, so)) return false;
    if (full) return true;
    const word = t.replace(/[.,;:!?)\]]{1,3}$/, '');
    const plain = COMMON_WORD.test(word) || (CAPITAL.test(word) && (!!rest || rows === 1 || (word.length > 3 && /[aeiouy]/.test(word))));
    const wants = /[?&][^=&?]*=$|&$/.test(end);
    if (!rest) {
      if (plain) return wants || /[+_-]$/.test(end);
      // "see https://x.dev/a." over "first"; but "index." over "html"
      if (rows === 1 && /[.,;:!?]$/.test(end) && /^[A-Za-z]+$/.test(word)) return end.endsWith('.') && LINK_EXT.has(word.toLowerCase());
      return true;
    }
    if ({ '"': '"', "'": "'", '`': '`', '<': '>', '[': ']' }[before.slice(-1)] === rest[0]) return true;
    if (plain) return false;
    if (wants || rows > 1) return !/^(?:a|i|e\.g|i\.e|and\/or)$/i.test(word);
    return /[?&%=]\w|\w\/\w/.test(t) && !/^(?:[\d/.:,-]+|and\/or|n\/a|yes\/no|i\/o|w\/o?)$/i.test(word);
  }
  // Was the address closed by what opened in front of it: "(https://x/a)", "**https://x/a**"?
  function isClosed(so, before) {
    const mark = /([)\]*_])[.,;:!?]{0,3}$/.exec(so.slice(-8));
    if (!mark) return false;
    if (mark[1] !== ')') return before.endsWith({ ']': '[', '*': '*', _: '_' }[mark[1]]);
    const n = (t, ch) => t.split(ch).length - 1;
    return n(so, ')') > n(so, '(') && n(before, '(') > n(before, ')');
  }
  // While one scrolls back, tmux writes where it is over the end of the first
  // row: "12:50:00 [22/340]". The end of an address under it is not to be seen.
  const TMUX_AT = /(?:\([^()]{1,30}\) ?)?(?:(?:\d\d:\d\d(?::\d\d)?|[A-Z][a-z]{2}\d\d|\d\d[A-Z][a-z]{2}) ?)?\[\d{1,9}\/\d{1,9}\]$/;
  // The web address at the end of line i, which runs to the edge, with all of
  // its rows. -> null: no address there; { url: '' }: one that must be no link;
  // { url }; each with parts: [{ line, from, to, url }], where url is what that
  // row leads to (null: to what is found in it alone).
  function urlRows(texts, ends, i, cols) {
    const a = ends[i];
    let at = a.length;
    while (at > 0 && a.length - at <= MAX_URL && !/[\s<>"'`]/.test(a[at - 1])) at--;
    if (a.length - at > MAX_URL) return null;
    const re = new RegExp(URL_RE.source, 'g');
    const word = a.slice(at);
    let m, raw = null;
    while ((m = re.exec(word))) if (m.index + m[0].length === word.length) { raw = m[0]; break; }
    if (raw === null || TMUX_AT.test(a.slice(-60))) return null;
    at += m.index;
    const before = a.slice(Math.max(0, at - 200), at);
    const parts = [{ line: i, from: at, to: a.length }];
    const none = { url: '', parts };
    if (isClosed(raw, before)) return null;
    const width = (t) => { const c = cellsOf(t); return c > cols ? c % cols || cols : c; };
    const w = width(a);
    const left = /^\s*/.exec(a)[0].length;
    const bullet = BULLET.exec(a.slice(0, 40));
    let indent = [0, left, bullet ? bullet[0].length : 0];
    // The host, and whether anything can still be added to it.
    const host = TO_HOST.exec(raw)[0];
    const open = host.length === raw.length;
    const own = urlEnd(raw, before);
    let so = raw;
    for (let j = i + 1; j < texts.length; j++) {
      const b = ends[j];
      const from = /^ {0,200}/.exec(b)[0].length;
      if (!indent.includes(from)) break;
      URL_PIECE.lastIndex = from;
      let t = (URL_PIECE.exec(b.length > from + MAX_URL ? b.slice(0, from + MAX_URL + 1) : b) || [''])[0];
      const md = t.indexOf('](');
      if (md >= 0) t = t.slice(0, md);
      if (!t) break;
      const to = from + t.length;
      const rest = b.slice(to, to + 200);
      if (rest && !/^[\s"'`<>\]\u3001\u3002\uff09\uff0c]/.test(rest) && t.length <= MAX_URL) break; // "abcを開く", or a mark that is not seen
      const full = !rest && width(b) === w && (w === cols || b.length === w);
      if (w < cols && to > w) break;
      if (j === i + 1 && open && !/^[/?#]/.test(t)) {
        const word = t.replace(/[.,;:!?)\]]{1,3}$/, '');
        return !/[A-Za-z0-9]/.test(t) || CAPITAL.test(word) || COMMON_WORD.test(word) || (!/@/.test(t) && startsOther(t, rest, full, so)) ? null : none;
      }
      if (own < host.length || (open && own < raw.length)) break; // "https://x.dev." is the end of a sentence
      if (!goesOn(so, t, rest, full, parts.length, before)) break;
      so += t;
      parts.push({ line: j, from, to });
      if (so.length > MAX_URL || parts.length > MAX_URL_ROWS) return none;
      if (!full || isClosed(so, before)) break;
      indent = [from];
    }
    if (parts.length === 1) return null;
    // Punctuation is left out at the end of the whole, not of each row.
    for (let extra = so.length - urlEnd(so, before); extra > 0;) {
      const last = parts[parts.length - 1];
      const n = Math.min(extra, last.to - last.from);
      last.to -= n; extra -= n; so = so.slice(0, -n);
      if (last.to === last.from) parts.pop();
    }
    // A row that is an address by itself, and those under it, lead to that one:
    // to what is read there, not to the host of a row further up.
    let leads = so;
    for (let k = 0, off = 0; k < parts.length; k++) {
      const p = parts[k];
      const t = so.slice(off, off + p.to - p.from);
      const h = k > 0 && TO_HOST.exec(t);
      if (h) {
        if (h[0] === t && k + 1 < parts.length && !/^[/?#]/.test(so.slice(off + t.length))) return none; // half a host, as above
        leads = so.slice(off);
      }
      p.url = h && k === parts.length - 1 ? null : leads;
      off += t.length;
    }
    return { url: so, parts };
  }

  // Spans per logical line, joining a path the app hard-wrapped at the edge
  // of the screen onto the next line's indented continuation, over as many
  // lines as it takes. A piece of a joined path has the whole of it as `path`,
  // and what the piece says by itself as `own` ("exports/" at the very edge,
  // with a new sentence under it): whoever checks takes the first that exists.
  function linkSpans(texts, cols) {
    const spans = texts.map((t) => findLinks(t));
    const ends = texts.map((t) => t.trimEnd());
    ends.forEach((a, i) => {
      const at = a.endsWith(']') && atEdge(a, cols) && TMUX_AT.exec(a.slice(-60));
      if (at) spans[i] = spans[i].filter((x) => !x.url || x.to < a.length - at[0].length);
    });
    for (let i = 0; i + 1 < texts.length; i++) {
      const a = ends[i];
      if (!atEdge(a, cols)) continue;
      // A URL running into the edge: the whole of it for each of its rows.
      const web = urlRows(texts, ends, i, cols);
      if (web) {
        for (const { line, from, to, url } of web.parts) {
          if (url === null) continue;
          spans[line] = spans[line].filter((x) => x.to <= from || x.from >= to);
          if (web.url) spans[line].push({ from, to, url });
        }
        // What is behind it in its last row may run into the edge as well.
        i = Math.max(i, web.parts[web.parts.length - 1].line - 1);
        continue;
      }
      let at = a.length;
      while (at > 0 && a.length - at < MAX_PATH && IN_NAME.test(a[at - 1])) at--;
      if (at === a.length || spans[i].some((x) => x.url && x.to > at)) continue;
      // The tail takes ":" for a drive ("C:\..."), which also glues on a label
      // ("file:/Users/..."): then the path starts after the last colon that
      // isn't a drive's.
      const tail = a.slice(at);
      const label = tail.indexOf(':', /^[A-Za-z]:[\\/]/.test(tail) ? 2 : 0);
      const starts = [at];
      if (label > 0 && IN_NAME.test(tail[label + 1] || '')) starts.push(at + label + 1);
      let best = null;
      for (const from of starts) {
        let joined = a.slice(from);
        const parts = [{ line: i, from, to: a.length }];
        for (let j = i + 1; j < texts.length && j - i < MAX_JOIN; j++) {
          const head = HEAD_RE.exec(texts[j].slice(0, 2 * MAX_PATH));
          if (!head || !head[2]) break;
          joined += head[2];
          const to = head[1].length + head[2].length;
          parts.push({ line: j, from: head[1].length, to });
          if (joined.length > MAX_PATH) break;
          // What is behind the name is the sentence's: ".", ")", "を保存".
          const hit = findPaths(joined).find((h) => h.from < a.length - from && h.to > joined.length - head[2].length);
          if (hit) {
            best = { path: hit.path, parts: parts.slice() };
            best.parts[0] = { ...parts[0], from: from + hit.from };
            best.parts[best.parts.length - 1] = { line: j, from: head[1].length, to: to - (joined.length - hit.to) };
          }
          // Goes on only where the line holds nothing else and is full too.
          if (to < ends[j].length || !atEdge(ends[j], cols)) break;
        }
        if (best) break;
      }
      if (!best) continue;
      // Under "see docs/rea" a "dme.md" is nothing by itself; under "in docs/"
      // it may be.
      let alone = true;
      for (const { line, from, to } of best.parts) {
        const own = alone && spans[line].find((x) => x.path && x.from === from && x.to <= to && !x.own);
        alone = !!own;
        spans[line] = spans[line].filter((x) => x.to <= from || x.from >= to).concat({ from, to, path: best.path, ...(own ? { own: { from: own.from, to: own.to, path: own.path } } : {}) });
      }
      i = best.parts[best.parts.length - 1].line - 1; // its rest may run into the edge as well
    }
    treePaths(texts).forEach((x, i) => { if (x) spans[i] = spans[i].filter((y) => y.url || y.to <= x.from || y.from >= x.to).concat(x.path ? x : []); });
    return spans.map((l) => l.sort((x, y) => x.from - y.from));
  }

  // Names with a space that were wrapped there or at the edge: "bracket" at
  // the end of a line, "v2.step" under it. Like findLonger these are guesses
  // that count only if they exist. -> per line [{ from, to, path }]
  const crossSeen = new Map();
  function crossLonger(texts, cols) {
    const out = texts.map(() => []);
    for (let i = 0; i + 1 < texts.length;) {
      const goesOn = (k) => {
        const a = texts[k].trimEnd(), b = texts[k + 1];
        const word = /^\s*([^\s\u200b\u2500-\u257f•●⏺⎿*|>-]\S*)/u.exec(b);
        return !!a && !!word && (atEdge(a, cols) || (cellsOf(a) % cols) + 1 + cellsOf(word[1]) > cols - 4);
      };
      let n = 1;
      while (n < MAX_JOIN && i + n < texts.length && goesOn(i + n - 1)) n++;
      if (n > 1) {
        const group = texts.slice(i, i + n);
        const key = `${cols}\n${group.join('\n')}`;
        let hits = crossSeen.get(key);
        if (!hits) {
          if (crossSeen.size > 200) crossSeen.clear();
          crossSeen.set(key, hits = crossGroup(group, cols));
        }
        for (const h of hits) out[i + h.line].push(h);
      }
      i += n;
    }
    return out;
  }
  function crossGroup(group, cols) {
    const hits = [];
    // At the edge a word may go on or a new one may begin: both are tried.
    for (const glue of [true, false]) {
      let all = '';
      const at = []; // [line, position] of every character
      let glued = false;
      group.forEach((t, line) => {
        const a = t.trimEnd(), start = line ? a.length - a.trimStart().length : 0;
        if (line) {
          const before = group[line - 1].trimEnd();
          if (atEdge(before, cols) && IN_NAME.test(before.slice(-1)) && IN_NAME.test(a[start] || '')) glued = true;
          if (!(glue && atEdge(before, cols) && IN_NAME.test(before.slice(-1)))) { all += ' '; at.push(null); }
        }
        for (let k = start; k < a.length; k++) at.push([line, k]);
        all += a.slice(start);
      });
      if (!glue && !glued) break;
      for (const x of findLonger(all, 200)) {
        const parts = new Map();
        for (let k = x.from; k < x.to; k++) {
          if (!at[k]) continue;
          const [line, c] = at[k];
          if (!parts.has(line)) parts.set(line, { line, from: c, to: c + 1, path: x.path });
          parts.get(line).to = c + 1;
        }
        if (parts.size > 1) hits.push(...parts.values());
      }
    }
    return hits;
  }

  // The output of `tree`, and the ones agents draw: a name in it is one in the
  // folder above it, and the README.md three levels down is not the one here.
  // -> per line { from, to, path } with the way there, or { from, to, path: '' }
  // for what is no name, or null for a line that is no part of a tree.
  const TREE_RE = /^([\s\u00a0│|]*)((?:[├└╰]|\|(?=-)|`(?=-)|\+(?=-))[─╌-]{1,3}[\s\u00a0]+)(\S.*)$/u;
  function treePaths(lines) {
    const out = lines.map(() => null);
    let open = []; // the folders above: [{ col, path }]
    let inTree = false;
    lines.forEach((t, i) => {
      const m = t.length < 1000 && TREE_RE.exec(t);
      if (!m) { inTree = false; return; }
      const col = m[1].length;
      if (!inTree) {
        inTree = true;
        // The line above says of what. Cut off at the top, only the end of a
        // path is known, which "…/" says to the server.
        const above = i ? lines[i - 1].replace(/^[\s\u00a0⎿⏺●•$>]+|[\s\u200b]+$/g, '') : '';
        const cut = /[│|]/.test(m[1]) || (i === 0 && col > 2);
        const root = cut ? '\u2026/' : /^\.[\\/]?$/.test(above) ? './'
          : above && !/[\s:]/.test(above.replace(/[\\/]$/, '')) && LETTER.test(above) && above.length < 300 ? above.replace(/[\\/]*$/, '/') : '';
        open = [{ col: -1, path: root }];
      }
      while (open.length > 1 && open[open.length - 1].col >= col) open.pop();
      // Sizes and dates in front, comments and the target of a link behind.
      const lead = /^\[[^\]]{1,60}\][\s\u00a0]+/.exec(m[3]);
      const from = m[1].length + m[2].length + (lead ? lead[0].length : 0);
      const name = t.slice(from).replace(/(?:\s{2,}|\s+(?:#|\/\/|->|→|←|–|—|\()).*$/, '').trimEnd().replace(/[*=@|]$/, '');
      const path = open[open.length - 1].path + name;
      open.push({ col, path: path.replace(/[\\/]*$/, '/') });
      out[i] = { from, to: from + name.length, path: LETTER.test(name) && name.length < 300 ? path : '', tree: true };
    });
    return out;
  }
  // xterm cuts the rows of its normal screen to size when it gets narrower, but
  // not those of the alternate one, where tmux and every full-screen program
  // draw: what was past the edge stays there unseen. Whoever reads a row that
  // wraps would find it in the middle of the line ("scratchppad"). There is no
  // public way to cut them; called after each resize.
  function trimAlternate(term) {
    try {
      const { alt } = term._core._bufferService.buffers;
      const none = alt.getNullCell();
      for (let y = 0; y < alt.lines.length; y++) {
        const line = alt.lines.get(y);
        if (line && line.length > term.cols) line.resize(term.cols, none);
      }
    } catch (_) { /* another xterm: as it was */ }
  }

  // xterm keeps its rows in a ring: once that is full (always so for the screen
  // of tmux), asking for the row below the last one gives the first.
  const rowAt = (buf, y) => (y >= buf.length ? undefined : buf.getLine(y));

  // The text rowsToHtml renders for rows [start, end), cell for cell.
  function rowsText(buf, start, end) {
    const cell = buf.getNullCell();
    let t = '';
    for (let y = start; y < end; y++) {
      const line = rowAt(buf, y);
      if (!line) continue;
      let last = line.length - 1;
      if (y === end - 1) while (last >= 0 && line.getCell(last, cell) && isBlankCell(cell)) last--;
      for (let x = 0; x <= last; x++) {
        if (!line.getCell(x, cell) || cell.getWidth() === 0) continue;
        t += cell.getChars() || ' ';
      }
    }
    return t;
  }

  // The same text with, for every character of it, the cell it is in.
  // -> { text, at: [[x, y], ...] }
  function rowsCells(buf, start, end) {
    const cell = buf.getNullCell();
    let text = '';
    const at = [];
    for (let y = start; y < end; y++) {
      const line = rowAt(buf, y);
      if (!line) continue;
      let last = line.length - 1;
      if (y === end - 1) while (last >= 0 && line.getCell(last, cell) && isBlankCell(cell)) last--;
      for (let x = 0; x <= last; x++) {
        if (!line.getCell(x, cell) || cell.getWidth() === 0) continue;
        const ch = cell.getChars() || ' ';
        text += ch;
        for (let i = 0; i < ch.length; i++) at.push([x, y]);
      }
    }
    return { text, at };
  }

  // Hyperlinks a program printed as such (OSC 8). xterm shows them itself but
  // has no public way to read them; where its inside looks different one day,
  // there are none here and the text is searched as any other.
  // -> [{ from, to, url } | { from, to, path }] in the text of rowsText.
  function oscSpans(term, buf, start, end) {
    const out = [];
    try {
      const svc = term._core._oscLinkService;
      if (!svc || !svc.getLinkData) return out;
      const cell = buf.getNullCell();
      let pos = 0, id = 0, open = null;
      for (let y = start; y < end; y++) {
        const line = rowAt(buf, y);
        if (!line) continue;
        for (let x = 0; x < line.length; x++) {
          if (!line.getCell(x, cell) || cell.getWidth() === 0) continue;
          const now = (cell.hasExtendedAttrs && cell.hasExtendedAttrs() && cell.extended && cell.extended.urlId) || 0;
          if (now !== id) {
            if (open) open.to = pos;
            open = null;
            id = now;
            const data = id && svc.getLinkData(id);
            const uri = data && String(data.uri || '');
            if (uri && uri.length <= 2048 && /^https?:\/\/[^\s"<>]+$/i.test(uri)) open = { from: pos, to: pos, url: uri };
            else if (uri && /^file:/i.test(uri) && linkTarget(uri)) open = { from: pos, to: pos, path: linkTarget(uri) };
            if (open) out.push(open);
          }
          pos += (cell.getChars() || ' ').length;
        }
      }
      if (open) open.to = pos;
    } catch (_) { return []; }
    return out;
  }
  // A web address can begin above these lines or end below them: history is
  // drawn in portions, and the terminal asks for one row and a few around it.
  // So the rows that may belong to one are read as well.
  // -> { lines, skip: how many were put in front, cut: the last one is full and
  // the screen ends with it }
  const PIECE_ROW = new RegExp(`^ *${URL_PIECE.source}$`);
  function wholeUrls(buf, lines, cols) {
    const text = (l) => (l[1] - l[0] > 100 ? '' : rowsText(buf, l[0], l[1]).trimEnd());
    // 2: ends in an address that may go on, 1: nothing but a piece of one, 0: neither
    const kind = (t) => {
      if (!atEdge(t, cols)) return 0;
      if (PIECE_ROW.test(t)) return 1;
      return /https?:\/\//.test(t.slice(-MAX_URL).split(/[\s<>"'`]/).pop()) ? 2 : 0;
    };
    const out = lines.slice();
    let skip = 0;
    if (/^ *[^\s\u2500-\u259f]/.test(text(out[0]).slice(0, cols))) {
      for (; skip < MAX_URL_ROWS && out[0][0] > 0; skip++) {
        let y = out[0][0] - 1;
        while (y > 0 && out[0][0] - y <= 100 && continues(buf, y)) y--;
        const k = kind(text([y, out[0][0]]));
        if (!k) break;
        out.unshift([y, out[0][0]]);
        if (k === 2) { skip++; break; }
      }
    }
    let k = kind(text(out[out.length - 1]));
    let cut = false;
    for (let n = 0; k && n < MAX_URL_ROWS; n++) {
      const y = out[out.length - 1][1];
      if (!rowAt(buf, y)) { cut = true; break; }
      let e = y + 1;
      while (e - y <= 100 && continues(buf, e)) e++;
      out.push([y, e]);
      k = kind(text(out[out.length - 1])) === 1;
    }
    return { lines: out, skip, cut };
  }
  // The whole link on the screen that matches: as the program marked it, else
  // put together from the rows it was broken over, if its end is there. -> '' if none.
  function screenLink(term, re) {
    const buf = term.buffer.active, from = buf.baseY, to = buf.baseY + term.rows;
    const hit = oscSpans(term, buf, from, to).find((s) => s.url && re.test(s.url));
    if (hit) return hit.url;
    const rows = [];
    for (let y = from; y < to; y++) { const l = buf.getLine(y); rows.push(l ? l.translateToString(true) : ''); }
    for (let y = 0; y < rows.length; y++) {
      if (!/^\s*https:\/\//.test(rows[y])) continue;
      let url = rows[y].trim(), k = y;
      while (rows[k].length >= term.cols && k + 1 < rows.length && /^\S+$/.test(rows[k + 1])) url += rows[++k];
      if (k + 1 < rows.length && !rows[k + 1].trim() && url.length <= 2048 && /^https:\/\/[^\s"<>]+$/.test(url) && re.test(url)) return url;
    }
    return '';
  }
  // The links of these logical lines of a screen: what programs marked wins
  // over what is found in the text.
  function screenSpans(term, buf, lines) {
    const there = lines.filter(([a]) => rowAt(buf, a)); // the terminal asks for rows below its last one, too
    if (!there.length) return lines.map(() => []);
    const near = wholeUrls(buf, there, term.cols);
    const texts = near.lines.map(([a, b]) => rowsText(buf, a, b));
    const all = linkSpans(texts, term.cols);
    if (near.cut) { // the rest of it is below the screen: half an address is no link
      let y = all.length - 1;
      const t = texts[y].trimEnd();
      const half = all[y].find((x) => x.url && !/\s/.test(t.slice(x.to)));
      // (The rows above it may lead to one that this is the last value of.)
      const same = (x) => !!x.url && x.url.includes(half.url);
      for (; half && y >= 0 && all[y].some(same); y--) all[y] = all[y].filter((x) => !same(x));
    }
    return all.slice(near.skip, near.skip + there.length).concat(lines.slice(there.length).map(() => [])).map((found, i) => {
      const osc = oscSpans(term, buf, lines[i][0], lines[i][1]);
      return osc.length ? osc.concat(found.filter((f) => !osc.some((o) => o.from < f.to && f.from < o.to))).sort((a, b) => a.from - b.from) : found;
    });
  }

  // Text of a program or a code block as HTML, its links marked.
  function linkText(text) {
    let html = '';
    const lines = String(text).split(/(?<=\n)/);
    const few = lines.slice(0, 2000);
    const tree = treePaths(few.map((l) => l.trimEnd()));
    few.forEach((line, i) => {
      let last = 0;
      const t = tree[i];
      for (const h of t ? findUrls(line).filter((u) => u.to <= t.from || u.from >= t.to).concat(t.path ? t : []).sort((a, b) => a.from - b.from) : findLinks(line)) {
        html += escapeHtml(line.slice(last, h.from)) + (h.url
          ? `<a class="web-link" href="${escapeHtml(h.url)}" target="_blank" rel="noopener noreferrer">`
          : `<a class="file-link" href="#" data-path="${escapeHtml(h.path)}"${h.tree ? ' data-tree="1"' : ''}>`) + escapeHtml(line.slice(h.from, h.to)) + '</a>';
        last = h.to;
      }
      html += escapeHtml(line.slice(last));
    });
    return html + escapeHtml(lines.slice(2000).join(''));
  }

  function rowsToHtml(buf, start, end, palette, theme, links) {
    const cell = buf.getNullCell();
    let html = '';
    let runStyle = null;
    let runText = '';
    let pos = 0;           // offset in the line's plain text
    let li = 0;            // next link span
    let inLink = null;
    const flush = () => {
      if (!runText) return;
      const t = escapeHtml(runText);
      html += runStyle ? `<span style="${runStyle}">${t}</span>` : t;
      runText = '';
    };
    for (let y = start; y < end; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      let last = line.length - 1;
      if (y === end - 1) {
        while (last >= 0 && line.getCell(last, cell) && isBlankCell(cell)) last--;
      }
      for (let x = 0; x <= last; x++) {
        if (!line.getCell(x, cell)) continue;
        if (cell.getWidth() === 0) continue; // trailing half of a wide glyph
        if (links) {
          if (inLink && pos >= inLink.to) { flush(); html += '</a>'; inLink = null; }
          if (!inLink && li < links.length && pos >= links[li].from) {
            flush();
            inLink = links[li++];
            html += inLink.url
              ? `<a class="web-link" href="${escapeHtml(inLink.url)}" target="_blank" rel="noopener noreferrer">`
              : `<a class="file-link" href="#" data-path="${escapeHtml(inLink.path)}"${inLink.tree ? ' data-tree="1"' : ''}${
                inLink.own && inLink.own.to === inLink.to ? ` data-own="${escapeHtml(inLink.own.path)}"` : ''}>`;
          }
        }
        const style = cellStyle(cell, palette, theme);
        if (style !== runStyle) { flush(); runStyle = style; }
        const ch = cell.getChars() || ' ';
        runText += ch;
        pos += ch.length;
      }
    }
    flush();
    if (inLink) html += '</a>';
    return html;
  }


  // Does row y go on with the text of the row above? isWrapped alone says so
  // too often: Windows' console sets it on whatever follows a row that is full
  // to the edge, and it stays on a row that is drawn over. Joined all the same,
  // such a row loses its indent (a browser drops spaces where a line breaks),
  // an empty one vanishes, and an input box is glued to the rule above it. So
  // not for a row that starts with a gap, below one that ends in a gap, or next
  // to a line or border of an app.
  function continues(buf, y) {
    const l = rowAt(buf, y), up = y > 0 ? buf.getLine(y - 1) : null;
    if (!l || !l.isWrapped || !up) return false;
    const cell = buf.getNullCell();
    // '' = the second half of a wide character
    const at = (line, x) => (x < 0 || !line.getCell(x, cell) ? ' ' : cell.getWidth() === 0 ? '' : cell.getChars() || ' ');
    const n = up.length, a = at(up, n - 1), b = at(l, 0);
    if (b === ' ' && at(l, 1) === ' ') return false;
    if (a === ' ' && at(up, n - 2) === ' ') return false;
    return a === b || !(DRAWN_RE.test(a) || DRAWN_RE.test(b));
  }
  const DRAWN_RE = /[\u2500-\u259f]/;

  // Split rows [start, end) into logical lines: [[rowStart, rowEnd), ...].
  function logicalLines(buf, start, end) {
    const out = [];
    let s = start;
    for (let y = start + 1; y < end; y++) {
      if (!continues(buf, y)) { out.push([s, y]); s = y; }
    }
    if (end > start) out.push([s, end]);
    return out;
  }

  // Plain text of rows [start, end) as logical lines -- for tests and copy.
  function bufferText(buf, start, end) {
    return logicalLines(buf, start, end).map(([a, b]) => {
      let s = '';
      for (let y = a; y < b; y++) {
        const l = buf.getLine(y);
        if (l) s += l.translateToString(y === b - 1);
      }
      return s;
    });
  }

  // Claude Code-style input box at the bottom of the screen (#144): a prompt
  // line ('>' or '❯') between two horizontal rules (or a rounded ╭─╮ / ╰─╯
  // box), followed by status lines ("auto mode on · esc to interrupt"). The
  // chat view has its own composer, so an EMPTY box is pure duplication.
  //   texts: plain text of each logical line; isEmptyPrompt(i): true when line
  //   i holds only the prompt glyph plus blank or dim (placeholder) text.
  // Returns { start, status } (hide lines start..end) or null.
  const RULE_RE = /^\s*[─━]{12,}\s*$/;
  // Claude writes labels into its box's upper rule: "───── ultracode ─", the
  // session's name. Only the upper one, and only with a prompt right under it.
  // A long name on a phone takes all of it but the last dash: " (Night) AmpBoard
  // capacitor-rule check… ─".
  const LABEL_RULE_RE = /^(?=.{12})(?:\s*─+)? \S(?:.*\S)? ─+\s*$/;
  const isTopRule = (s) => RULE_RE.test(s) || LABEL_RULE_RE.test(s);
  // A draft with more rows than the box may have: "─── ↑ 6 more ─────", also
  // "─── History 3/3 · ↑ 6 more lines ───", over its first row in view (which
  // has no prompt), "─── ↓ 5 more ─────" under the last one. With a name in it:
  // "─── ↑ 6 more  (Night) AmpBoard capacit… ─".
  const CUT_RULE_RE = /^(?=.{12})\s*─+ (?:\S.* · )?↑ (\d+) more(?: lines?)?(?: ─|  ?\S.* ─+\s*$)/;
  const CUT_END_RE = /^(?=.{12})\s*─+ ↓ (\d+) more(?: lines?)? ─/;
  const BOX_TOP_RE = /^\s*╭─{10,}╮\s*$/;
  const BOX_BOT_RE = /^\s*╰─{10,}╯\s*$/;
  const PROMPT_RE = /^\s*│?\s*[>❯]/;
  function findInputBox(texts, isEmptyPrompt) {
    // The box is near the bottom: only status lines may follow it.
    const low = Math.max(1, texts.length - 8);
    for (let i = texts.length - 1; i >= low; i--) {
      const ruled = RULE_RE.test(texts[i]);
      if (!ruled && !BOX_BOT_RE.test(texts[i])) continue;
      const j = i - 2; // exactly one prompt line between the rules
      if (j < 0) return null;
      const opens = ruled ? isTopRule(texts[j]) : BOX_TOP_RE.test(texts[j]);
      if (!opens || !PROMPT_RE.test(texts[j + 1])) continue;
      if (!isEmptyPrompt(j + 1)) return null; // a draft is in there: show it
      const status = texts.slice(i + 1).map((t) => t.trim()).filter(Boolean).join(' · ');
      return { start: j, status };
    }
    return null;
  }

  // Is the prompt line (buffer rows [a, b)) empty apart from the glyph and dim
  // placeholder text?
  function promptIsEmpty(buf, a, b) {
    const cell = buf.getNullCell();
    let seenGlyph = false;
    // An app that draws its own cursor puts it on the placeholder's first
    // letter: that one is inverse, the rest dim.
    let drawnCursor = false, any = false;
    for (let y = a; y < b; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      for (let x = 0; x < line.length; x++) {
        if (!line.getCell(x, cell)) continue;
        const ch = cell.getChars();
        if (!seenGlyph) { if (ch === '>' || ch === '❯') seenGlyph = true; continue; }
        if (ch === '' || ch === ' ' || ch === '│' || ch === ' ') continue;
        if (!cell.isDim()) {
          if (any || !cell.isInverse()) return false;
          drawnCursor = true;
        } else drawnCursor = false;
        any = true;
      }
    }
    return seenGlyph && !drawnCursor;
  }

  // ---- Linked shell composer (#144) ----------------------------------------
  // In a shell, the composer streams edits to the shell's line as you type, so
  // Tab completion and history work; the shell's line is read back after them.

  // Bytes that turn the shell line `from` into `to`, assuming the shell's
  // cursor is at the end of the line: DEL back to the common prefix, then type
  // the rest. Counted in code points (a shell deletes one character per DEL).
  function composerEdit(from, to) {
    const a = Array.from(from || '');
    const b = Array.from(to || '');
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    return '\x7f'.repeat(a.length - p) + b.slice(p).join('');
  }

  // iOS "smart" text that breaks shell commands: curly quotes, the em dash it
  // makes from "--", the ellipsis it makes from "...", no-break spaces.
  function plainPunct(s) {
    return String(s)
      .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
      .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
      .replace(/[\u2014\u2013]/g, '--')
      .replace(/\u2026/g, '...')
      .replace(/\u00A0/g, ' ');
  }

  // The cursor's offset in cells from the start of its logical line.
  function cursorOffset(buf, cols) {
    const row = buf.baseY + buf.cursorY;
    let start = row;
    while (start > 0 && buf.getLine(start) && buf.getLine(start).isWrapped) start--;
    return (row - start) * cols + buf.cursorX;
  }

  // The shell's input: cells [promptLen, cursor) of the cursor's logical line.
  // promptLen is cursorOffset() taken when the line was empty. Cells, not
  // string indices, so wide glyphs stay aligned. -> string, or null if the
  // cursor is left of the prompt (it moved to some other kind of line).
  // startRow: the buffer row the line starts on, when known (a marker set
  // when the line was empty). Windows' ConPTY repaints a row it redraws as a
  // line of its own, so a wrapped prompt's continuation row can lose its
  // isWrapped flag mid-edit (PSReadLine redrawing after Tab) -- walking the
  // flags then starts at the wrong row and nothing reads back.
  function readShellInput(buf, cols, promptLen, startRow) {
    const row = buf.baseY + buf.cursorY;
    let start = row;
    if (Number.isInteger(startRow) && startRow >= 0 && startRow <= row && row - startRow <= 64) start = startRow;
    else while (start > 0 && buf.getLine(start) && buf.getLine(start).isWrapped) start--;
    const end = (row - start) * cols + buf.cursorX;
    if (end < promptLen) return null;
    const cell = buf.getNullCell();
    const cells = [];
    let written = 0;
    for (let y = start; y <= row; y++) {
      const line = buf.getLine(y);
      for (let x = 0; x < cols; x++) {
        if (!line || !line.getCell(x, cell)) { cells.push(' '); continue; }
        cells.push(cell.getWidth() === 0 ? '' : (cell.getChars() || ' '));
        if (cell.getChars() !== '' || cell.getWidth() === 0) written = cells.length;
      }
      // A row that continues below but ends in cells nothing was written to
      // broke at an older, narrower width: that gap is not part of the text.
      if (y < row && written < cells.length && written > (y - start) * cols) cells.fill('', written);
    }
    return cells.slice(promptLen, end).join('');
  }

  // Text a line editor would act on instead of inserting: a newline submits,
  // a tab completes. It is pasted on send, never typed key by key.
  function needsPaste(s) { return /[\x00-\x1f\x7f]/.test(s); }

  // The shell's input line, found by its prompt: the nearest row at or above
  // the cursor that starts with it, when every row from there to the cursor
  // continues the one before. isWrapped alone isn't enough: a shell redrawing
  // a long line (after a resize, a completion) breaks it at the edge itself.
  // -> { row, text } (text: what is typed, up to the cursor) or null.
  function findShellLine(buf, cols, prompt) {
    if (!prompt || !prompt.trim()) return null;
    return shellLineAt(buf, cols, (full) => (full.startsWith(prompt) ? prompt.length : -1))
      // Learned at another width (only the end of a prompt broken in two), or
      // before a cd.
      || shellLineAt(buf, cols, (full) => {
        const p = promptPart(full) || full;
        return genericPrompt(p) && samePrompt(p, prompt) ? p.length : -1;
      });
  }
  // The prompt of a shell whose prompt isn't known yet, from the line the
  // cursor is on, or ''. The line may hold text already (an uploaded file's
  // path, a draft) and run over several rows: its last row is not a prompt.
  // loose: take anything that could be one (maybePrompt).
  function learnPrompt(buf, cols, loose) {
    const before = readShellInput(buf, cols, 0) || '';
    let prompt = '', rows = 0;
    shellLineAt(buf, cols, (full) => { rows++; prompt = promptPart(full); return prompt ? 0 : -1; });
    // (Under a row that is full to the edge it may be the rest of that one.)
    return prompt || (loose && rows === 1 + (cursorOffset(buf, cols) - buf.cursorX) / cols && maybePrompt(before) ? before : '');
  }
  function shellLineAt(buf, cols, promptLen) {
    const cur = buf.baseY + buf.cursorY;
    const cell = buf.getNullCell();
    for (let r = cur; r >= Math.max(0, cur - 20); r--) {
      const full = readShellInput(buf, cols, 0, r);
      const n = full === null ? -1 : promptLen(full);
      if (n >= 0) return { row: r, text: full.slice(n) };
      const line = buf.getLine(r);
      if (r === 0 || !line || line.isWrapped) continue;
      // The row above must run to the edge for this one to continue it.
      const up = buf.getLine(r - 1);
      if (!up || !up.getCell(cols - 1, cell) || (cell.getChars() === '' && cell.getWidth() !== 0)) return null;
    }
    return null;
  }

  // Text of the line right of the cursor: someone moved back in it. A shell's
  // own suggestion (dim or grey) and a prompt on the right, a gap away, are
  // not part of the line. -> '' when the cursor is at its end.
  function lineTail(buf, cols) {
    const cell = buf.getNullCell();
    let y = buf.baseY + buf.cursorY, x = buf.cursorX, gap = 0, out = '';
    for (;;) {
      if (x >= cols) {
        y++; x = 0;
        if (!buf.getLine(y) || !buf.getLine(y).isWrapped) break;
      }
      const l = buf.getLine(y);
      if (!l || !l.getCell(x++, cell)) break;
      if (cell.getWidth() === 0) continue;
      const ch = cell.getChars();
      if (ch === '' || ch === ' ') { if (++gap > 2) break; out += ' '; continue; }
      if (!out.trim() && isGrey(cell)) return '';
      gap = 0;
      out += ch;
    }
    return out.trimEnd();
  }
  function isGrey(cell) {
    if (cell.isDim()) return true;
    const v = cell.getFgColor();
    if (cell.isFgPalette()) return v === 8 || (v >= 232 && v <= 250);
    if (!cell.isFgRGB()) return false;
    const c = [(v >> 16) & 255, (v >> 8) & 255, v & 255];
    return Math.max(...c) - Math.min(...c) < 24 && Math.max(...c) < 176;
  }

  // ---- Where the composer's text goes ---------------------------------------
  // One decision, made here and nowhere else: composerTarget(). The server's
  // report of what runs in the foreground (the `pane` message) wins; the
  // screen is only read for what it can't say, and stands in for it on a
  // server that doesn't send it.

  // PowerShell's and cmd's prompts can't be mistaken for anything else, and
  // nothing else's (">>> ", "sqlite> ") for theirs.
  const WIN_PROMPT = /^(?:\[[^\]]*\]:\s*)?(?:\([^)]*\)\s*)?PS [^>]*>$|^[A-Za-z]:\\[^>]*>$/;
  // The prompt of something that reads its own language: Python, sqlite, irb.
  const REPL_PROMPT = /^(?:>>>|\.\.\.|>|[^\s~/\\]*[\w)]>)$/;
  const isReplPrompt = (s) => REPL_PROMPT.test(String(s || '').trim());
  const isWinPrompt = (s) => WIN_PROMPT.test(String(s || '').trimEnd());
  // Does the text left of the cursor read as a shell prompt? Judged by its
  // shape, for a window whose own prompt hasn't been seen yet.
  function genericPrompt(before) {
    const t = String(before || '').replace(/\s+$/, '');
    if (!t || t.length > 300) return false;
    if (WIN_PROMPT.test(t)) return true;
    if (REPL_PROMPT.test(t)) return false;
    if (/[\uE0A0-\uE0D4❯›»➜λ]$/.test(t)) return true;                                        // powerline, starship
    if (t.length === before.length) return false; // the rest leave a space before the cursor
    if (/^\s*[➜λ❱⟩▲]\s/.test(before)) return true; // oh-my-zsh's default: "➜  dir "
    if (/%$/.test(t)) return !/\d%$/.test(t);       // "45%" is progress
    if (/\$$/.test(t)) return true;
    if (/#$/.test(t)) return !/##$/.test(t);        // curl's progress bar
    return /[\w~/\\\])}]>$/.test(t);                // fish; not "Continue? >"
  }
  // The same prompt as `learned`, allowing for what changes in one (the
  // directory, a git branch, $ becoming #): the same ending, or the same
  // opening symbol.
  function samePrompt(before, learned) {
    if (!learned || !learned.trim() || !before) return false;
    if (before === learned) return true;
    const a = before.replace(/\s+$/, ''), b = learned.replace(/\s+$/, '');
    if (WIN_PROMPT.test(b)) return WIN_PROMPT.test(a);
    // A long prompt that wrapped ends in "dir>": an agent's or a REPL's bare
    // mark is not that.
    if (/^(?:>>>|\.\.\.|>)$/.test(a) && a !== b) return false;
    if (REPL_PROMPT.test(a) && !REPL_PROMPT.test(b)) return false;
    if (!a || before.length - a.length !== learned.length - b.length) return false;
    const la = a[a.length - 1], lb = b[b.length - 1];
    if (/[^\w\s~./:?)\]]/.test(lb)) {
      if (/\d%$/.test(a) && !/\d%$/.test(b)) return false;
      if (/##$/.test(a) && !/##$/.test(b)) return false;
      if (la === lb || (/[$#%]/.test(la) && /[$#%]/.test(lb))) return true;
    }
    const fa = a.trimStart()[0], fb = b.trimStart()[0];
    return fa === fb && /[^\w\s~./([<\-*]/.test(fb);
  }
  // At a shell prompt: the learned one when there is one, else any.
  function isPrompt(before, learned) {
    if (isWinPrompt(before)) return true; // cmd started in PowerShell
    return learned && learned.trim() ? samePrompt(before, learned) : genericPrompt(before);
  }
  // Not a prompt we know, but it could be one: a line that leaves the cursor
  // after a space and doesn't ask anything. Only believed when the server says
  // the shell itself is in the foreground and nothing has moved for a while.
  function maybePrompt(before) {
    const t = String(before || '').replace(/\s+$/, '');
    return !!t && t.length < before.length && t.length <= 300
      && !/[:?：]$|\d%$|##$|[[(]\s*[yY](?:es)?\s*\/\s*[nN]o?\s*[\])]/.test(t);
  }
  // The prompt at the start of a line that already holds typed text, or ''.
  function promptPart(before) {
    const m = /^(.*?(?:PS [^>]*>|[$#%❯›»>])\s)\S/.exec(String(before || ''));
    return m && genericPrompt(m[1]) ? m[1] : '';
  }
  // The cursor sits after "Password:", "[sudo] password for me:", "Enter
  // passphrase for key '…':", "Password for 'https://…':", "Passwort:".
  function asksPassword(before) {
    return /(?:\b(?:passphrase|passcode|pin|senha)\b|\bpasswor[dt]\b|kennwort|wachtwoord|mot de passe|contraseña|hasło|парол|密码|密碼|パスワード|암호|비밀번호)[^?？]{0,160}[:：]\s*$/i.test(String(before || ''));
  }
  // A pager waiting for a key. git, psql or systemctl start one that stays on
  // the normal screen, and its name is not what the server sees.
  function atPager(before) {
    return /^:\s*$|\(END\)\s*$|^--\s?More\s?--|^lines \d+-\d+/.test(String(before || ''));
  }

  const baseName = (s) => String(s || '').split(/[\\/]/).pop().replace(/\.exe$/i, '').replace(/^-/, '');
  // Programs that put another shell in the window. Whether one is at its
  // prompt only the screen can tell.
  const HOSTS_SHELL = /^(?:ba|z|fi|da|k|mk|c|tc|a|)sh$|^(?:nu|elvish|xonsh|pwsh|powershell|cmd|ssh|mosh(?:-client)?|autossh|su|sudo|doas|wsl|docker|podman|nerdctl|kubectl|oc|lxc|incus|multipass|limactl|vagrant|chroot|nsenter|unshare|runuser|login|script|machinectl|nix|nix-shell|distrobox|toolbox)$/i;
  // Never an agent, whatever text is on the screen.
  const NOT_AGENT = /^(?:n?vim?|view|vimdiff|nano|pico|emacs(?:client)?|micro|hx|helix|less|more|most|man|bat|cat|tail|head|top|htop|btop|tig|lazygit|mc|ranger|git)$/i;

  // Act on single keys whatever the screen they draw on (`less -X`, top).
  const TAKES_KEYS = /^(?:n?vim?|view|vimdiff|nano|pico|emacs(?:client)?|micro|hx|helix|less|more|most|man|top|htop|btop|tig|lazygit|mc|ranger)$/i;

  // in: {
  //   pane    the server's {type:'pane'} message ({ fg, cmd, agent, alt,
  //           noEcho }), or null when there is none; any field may be null
  //   screen  {
  //     ready      something has been drawn since the window was opened
  //     settled    and it has stopped changing
  //     blank      nothing on it
  //     alt        the browser's terminal is on the alternate screen
  //     before     the cursor's line up to the cursor
  //     row        the same of its last row alone (less fills a row to the edge
  //                and draws its ":" as if that went on)
  //     prompt     this window's own prompt, once seen
  //     onLine     the cursor is on a line that starts with it (findShellLine)
  //     agent      id of the agent whose input box is on screen, in use
  //     agentSeen  id of the agent whose box was there before (it hides it
  //                for a picker or a question)
  //     looksAgent id of the agent the screen reads as (tui-detect)
  //     hint       id of the agent the server's chat API names
  //     tuiShell   tui-detect has settled on the shell
  //     busyMs     how long the last command has been running, -1 when none is
  //     lastCmd    its name
  //   }
  //   pin     { mode: 'auto' | 'shell' | agent id, cmd } -- what the user says
  //           the running program `cmd` is
  //   label   agent id -> name
  // }
  // -> { kind: 'shell' | 'agent' | 'program' | 'password' | 'fullscreen',
  //      name, id (an agent's), by: 'pane' | 'screen' | 'pin' }
  //    or null while nothing is known yet.
  function composerTarget({ pane, screen, pin, label } = {}) {
    const p = pane || {}, s = screen || {};
    const before = s.before || '';
    const row = s.row === undefined ? before : s.row;
    const cmd = baseName(p.cmd);
    const last = baseName(s.lastCmd);
    const to = (kind, name, by, id) => ({ kind, name: name || '', id: id || null, by });
    const agent = (id, by) => to('agent', (label && label(id)) || id, by, id);
    const atPrompt = isPrompt(before, s.prompt);
    const alt = typeof p.alt === 'boolean' ? p.alt : !!s.alt;
    const busy = s.busyMs >= 0;
    // Asked for on the screen (not typed there: `echo "password:`). Believed
    // even if the server last saw the echo on: that may be a moment old, and
    // hiding too much does no harm.
    const asks = asksPassword(before) && !(s.prompt && before.startsWith(s.prompt)) && !promptPart(before);

    // The terminal hides what is typed: a password, whoever asks.
    if (p.noEcho === true) return to('password', p.fg === 'program' ? cmd : last, 'pane');

    if (p.fg === 'shell') {
      // The shell itself is reading, but not at its prompt: `read`, a loop.
      // (A moment's grace, so a quick command doesn't flash past.)
      if (busy && !atPrompt && asks) return to('password', last, 'screen');
      if (busy && s.busyMs > 400 && !atPrompt) return to('program', last, 'pane');
      return to('shell', cmd, 'pane'); // no pin or old screen says otherwise
    }

    if (p.fg === 'program') {
      const who = cmd || (busy ? last : ''); // (Windows knows that it is one, not which)
      const mode = pin && pin.mode && pin.mode !== 'auto' && (!pin.cmd || pin.cmd === cmd) ? pin.mode : 'auto';
      if (mode === 'shell') return to('shell', cmd, 'pin');
      if (mode !== 'auto') return agent(mode, 'pin');
      if (p.agent) return agent(p.agent, 'pane');
      if (!NOT_AGENT.test(cmd)) {
        if (s.agent) return agent(s.agent, 'screen');
        if (s.agentSeen) return agent(s.agentSeen, 'screen');
        // (A program that only talks like one, or output an agent left: no.)
        if (s.looksAgent && s.looksAgent !== 'generic') return agent(s.looksAgent, 'screen');
      }
      if (alt || TAKES_KEYS.test(who) || atPager(row)) return to('fullscreen', who, 'pane');
      if (asks) return to('password', who, 'screen');
      // (With or without a command typed behind the prompt.)
      // (Not told which program: only what can be nothing but a prompt.)
      if (!cmd && (genericPrompt(before) || promptPart(before))) return to('shell', who, 'screen');
      if (HOSTS_SHELL.test(cmd) && (genericPrompt(before) || samePrompt(before, s.prompt) || s.onLine || promptPart(before))) return to('shell', cmd, 'screen');
      return to('program', who, 'pane');
    }

    // No word from the server: the screen, most telling first.
    if (!s.ready) return null;
    if (asks) return to('password', last, 'screen');
    if (pin && pin.mode === 'shell') return to('shell', '', 'pin');
    if (pin && pin.mode && pin.mode !== 'auto') return agent(pin.mode, 'pin');
    if (s.agent) return agent(s.agent, 'screen');
    // (A command of ours that only talks like an agent: see above.)
    const was = s.agentSeen || (s.looksAgent === 'generic' && busy && last ? null : s.looksAgent) || s.hint;
    // The window's own prompt starts the cursor's line, typed text or not.
    // (Unless that prompt is as short as a box's mark.)
    const ownLine = !!s.prompt && (before === s.prompt || (!/^[>❯›]?$/.test(s.prompt.trim()) && (s.onLine || before.startsWith(s.prompt))));
    if (was && !ownLine && !(atPrompt && s.tuiShell)) return agent(was, 'screen');
    if (alt || (busy && s.busyMs > 400 && TAKES_KEYS.test(last) && !atPrompt) || atPager(row)) return to('fullscreen', last, 'screen');
    if (atPrompt) return to('shell', '', 'screen');
    // Another shell started from this one (WSL or git's bash in PowerShell).
    if (busy && HOSTS_SHELL.test(last) && (genericPrompt(before) || promptPart(before))) return to('shell', last, 'screen');
    if (before.trim() !== '>' && REPL_PROMPT.test(before.trim())) return to('program', busy ? last : '', 'screen');
    if (busy && s.busyMs > 400) return to('program', last, 'screen');
    if (!busy && s.settled && !s.blank && !before.trim()) return to('program', '', 'screen');
    return to('shell', '', 'screen');
  }

  // May a draft begun for `from` go to `to` without asking? A change of kind
  // may not: a message must not run as a command. Text typed right behind a
  // command (from.ahead) was meant for whatever that command leaves in front.
  function draftFits(from, to) {
    if (!from || !to || from.kind === null) return true;
    if (from.ahead && (to.kind === 'shell' || to.kind === 'program')) return true;
    if (from.kind !== to.kind) return false;
    if (!from.name || !to.name || from.name === to.name) return true;
    // Another machine's shell, the next program in a script, another agent:
    // another place. (An agent's name read off the screen may be a first guess.)
    return to.kind === 'agent' && !(from.by === 'pane' && to.by === 'pane');
  }

  // What the composer says about a target.
  function targetText(t) {
    if (!t) return { label: 'Connecting…', placeholder: 'Connecting…', send: 'Send' };
    const n = t.name;
    switch (t.kind) {
      case 'shell': return { label: n ? `Shell · ${n}` : 'Shell', placeholder: 'Command · Tab completes', send: 'Run' };
      case 'agent': return { label: n || 'Agent', placeholder: `Message ${n || 'the agent'}`, send: 'Send' };
      case 'program': return { label: `Input to ${n || 'the running program'}`, placeholder: `Typed into ${n || 'the program'}, then Enter`, send: 'Enter' };
      case 'password': return { label: n ? `Password for ${n}` : 'Password', placeholder: 'Hidden, not kept', send: 'Enter' };
      default: return { label: `${n || 'Full screen'}: use the terminal`, placeholder: `${n || 'This program'} takes keys, not text`, send: 'Open' };
    }
  }

  // The prompt of the shell in the open window, set by the page as it learns
  // it. agentRuns: the server sees an agent in the foreground.
  let knownPrompt = '', agentRuns = false;
  function setKnownPrompt(p, runs) { knownPrompt = String(p || ''); agentRuns = !!runs; }

  // An input box whose agent is gone (suspended, crashed, a dropped ssh)
  // stays on the screen, with the shell's prompt or another program's under
  // it. A live agent keeps the cursor in its box, or parks it on an empty
  // spot below its footer. bottom: the box's last row.
  function boxLeftOver(buf, bottom) {
    const cur = buf.baseY + buf.cursorY;
    if (cur <= bottom) return false;
    // The window's own prompt under the box: the shell has been back since,
    // whatever runs now. (A prompt as short as a box's own mark says nothing.
    // And under a live agent it is its status line, made to look like one.)
    const head = agentRuns || /^[>❯›]?\s*$/.test(knownPrompt) ? '' : knownPrompt;
    if (head) {
      for (let y = bottom + 1; y <= cur; y++) {
        const l = buf.getLine(y);
        if (!l || l.isWrapped) continue;
        // With its space: "$ " is a prompt, "$0.12" is not.
        if (l.translateToString(false).startsWith(head.slice(0, l.length))) return true;
      }
    }
    if (buf.cursorX === 0) return false;
    let y = cur;
    while (y > bottom + 1 && buf.getLine(y) && buf.getLine(y).isWrapped) y--;
    let before = '';
    for (; y <= cur; y++) {
      const l = buf.getLine(y);
      if (l) before += y < cur ? l.translateToString(false) : l.translateToString(false, 0, buf.cursorX);
    }
    return genericPrompt(before) || /[>:?]\s$/.test(before) || !!promptPart(before);
  }

  // A suggestion menu drawn next to an input box (Claude Code's "/" commands,
  // "@" files): entries indented a little, the highlighted one marked with a
  // selection glyph, long descriptions wrapped onto deeply indented lines.
  // The marker is required, so plain text next to the box never counts.
  // lines: the block, top to bottom. -> { items: [{ label, desc }], selected }
  // or null.
  function parseSuggestMenu(lines) {
    const items = [];
    let selected = -1;
    for (const raw of lines) {
      if (!raw.trim()) continue;
      const m = /^(\s*)([\u276F\u203A>])?(\s*)(\S.*)$/.exec(raw);
      const indent = m[1].length + (m[2] ? 1 : 0) + m[3].length;
      if (indent >= 8 && items.length) { // continuation of the description
        const it = items[items.length - 1];
        it.desc = (it.desc + ' ' + m[4].trim()).trim();
        continue;
      }
      const body = m[4];
      const split = /^(\S+(?: \S+)*?)\s{2,}(.*)$/.exec(body);
      if (m[2]) selected = items.length;
      items.push({ label: split ? split[1] : body.trim(), desc: split ? split[2].trim() : '' });
    }
    if (selected < 0 || !items.length) return null;
    return { items, selected };
  }

  // Rank slash commands for what's typed after "/": name prefix first, then
  // a prefix of the part after a plugin's "plugin:" namespace or of any
  // "-"-separated word, then anywhere in the name; table order within each.
  // list: [{ name, desc }]. -> up to max entries.
  function filterCommands(list, query, max) {
    const q = String(query || '').toLowerCase();
    const rank = (n) => {
      n = n.toLowerCase();
      if (!q) return 0;
      if (n.startsWith(q)) return 0;
      const tail = n.slice(n.indexOf(':') + 1);
      if (tail.startsWith(q) || n.split(/[:-]/).some((w) => w.startsWith(q))) return 1;
      return n.includes(q) ? 2 : -1;
    };
    return (list || []).map((c, i) => ({ c, i, r: rank(c.name) }))
      .filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r || a.i - b.i)
      .slice(0, max || 60)
      .map((x) => x.c);
  }

  // Claude Code's input box on the current screen: the text after the prompt
  // glyph between the rules ('' when it holds only the dim placeholder), and
  // the rows drawn under the box -- the slash-command or @-file suggestions
  // while typing, else the mode line. -> { text, below } or null.
  // Rows of a draft back into its text. The app word-wraps a long draft at
  // the box width: a row ends early only if the next word didn't fit, so a
  // row that could have taken the next row's first word ended at a real
  // newline; otherwise it is one line, rejoined with the space the wrap
  // swallowed (or none, when a long word was cut at the edge).
  function joinWrapped(lines, avail) {
    if (!lines.length) return '';
    let text = lines[0];
    for (let i = 1; i < lines.length; i++) {
      const prev = lines[i - 1], next = lines[i];
      const word = (/^\S+/.exec(next) || [''])[0];
      if (avail > 0 && prev.length >= avail) text += next;                     // cut at the edge
      else if (avail > 0 && word && prev.length + 1 + word.length > avail) text += ' ' + next; // word wrap
      else text += '\n' + next;
    }
    return text;
  }

  // Its box in shell mode: "! ls". What is typed there reads "!ls" here, as it was.
  const SHELL_RE = /^![\s\u00A0]/;
  function readClaudeInput(buf, rows) {
    const base = buf.baseY;
    const txt = (y) => { const l = buf.getLine(y); return l ? l.translateToString(true) : ''; };
    // (Up from the last row there is: the classic renderer leaves the rest of a
    // tall window empty.)
    let end = base + rows - 1;
    while (end > base && !txt(end).trim()) end--;
    const lo = Math.max(base, end - 39);
    for (let b = end; b > lo; b--) {
      const tb = txt(b);
      const cutEnd = CUT_END_RE.exec(tb);
      if (!cutEnd && !RULE_RE.test(tb) && !BOX_BOT_RE.test(tb)) continue;
      for (let t = b - 2; t >= Math.max(lo, b - 20); t--) {
        const tt = txt(t);
        const cutTop = CUT_RULE_RE.exec(tt);
        if (!cutTop && (!(isTopRule(tt) || BOX_TOP_RE.test(tt)) || !(PROMPT_RE.test(txt(t + 1)) || SHELL_RE.test(txt(t + 1) + ' ')))) continue;
        const shell = !cutTop && SHELL_RE.test(txt(t + 1) + ' ') ? '!' : '';
        if (boxLeftOver(buf, b)) return null;
        const below = [];
        for (let y = b + 1; y < base + rows; y++) below.push(txt(y));
        while (below.length && !below[below.length - 1].trim()) below.pop();
        // Full-screen Claude draws its menu above the box: the block between
        // the box and the nearest blank line.
        const above = [];
        for (let y = t - 1; y >= base && txt(y).trim(); y--) above.unshift(txt(y));
        const over = parseSuggestMenu(above);
        const menuTop = over ? t - above.length : null;
        const menu = over || parseSuggestMenu(below.filter((l) => !/shift\+tab to cycle/i.test(l)));
        if (b === t + 2 && promptIsEmpty(buf, t + 1, t + 2)) return { text: shell, below, menu, menuTop, top: t, bottom: b };
        const lines = [];
        let avail = 0;
        for (let y = t + 1; y < b; y++) {
          const raw = txt(y);
          let s = raw.replace(/^\s*\u2502/, '').replace(/\u2502\s*$/, '');
          const lead = s.length;
          s = y === t + 1 && !cutTop ? s.replace(/^\s*[>\u276F!][\s\u00A0]?/, '') : s.replace(/^ {1,2}/, '');
          if (y === t + 1) {
            // Width a draft row can hold: the line width less the prompt and
            // any box border.
            const line = buf.getLine(y);
            const width = line ? line.length : raw.length;
            avail = width - (lead - s.length) - (/\u2502\s*$/.test(raw) ? 2 : 0) - (/^\s*\u2502/.test(raw) ? 1 : 0);
          }
          lines.push(s.replace(/\s+$/, ''));
        }
        // cut: text is only what is in view; hidden: the rows that are not;
        // cutEnd: its end is among them (so the caret is not there).
        const hidden = (cutTop ? +cutTop[1] : 0) + (cutEnd ? +cutEnd[1] : 0);
        return { text: shell + joinWrapped(lines, avail), cut: !!(cutTop || cutEnd), cutEnd: !!cutEnd, hidden, below, menu, menuTop, top: t, bottom: b };
      }
    }
    return null;
  }

  function lineEl(doc, html) {
    const el = doc.createElement('div');
    el.className = 'chat-line';
    el.innerHTML = html || '​'; // keep blank lines one line tall
    return el;
  }

  class ChatRenderer {
    // historyEl: frozen lines are appended here. liveEl: replaced each render.
    constructor(term, historyEl, liveEl, opts = {}) {
      this.term = term;
      this.historyEl = historyEl;
      this.liveEl = liveEl;
      this.doc = historyEl.ownerDocument;
      this.theme = opts.theme || (term.options && term.options.theme) || {};
      this.palette = buildPalette(this.theme);
      this.frozenRows = 0;   // normal-buffer rows [0, frozenRows) are in historyEl
      this.frozen = [];      // [{el, rows}] in order, one per logical line
      this.marker = null;    // at row frozenRows, tracks trimming
      this.lastLive = null;
      // Hide an empty app input box (Claude Code); its status line goes to
      // onStatus(text) instead ('' when there is none).
      this.hideInputBox = opts.hideInputBox !== false;
      this.onStatus = opts.onStatus || null;
      // findBox(buf, lines): an agent adapter's own empty-box finder ->
      // { start (logical line index), status } | null (no box to hide), or
      // undefined to use the Claude Code shapes below.
      this.findBox = opts.findBox || null;
      this.status = '';
    }

    // later: the caller resets, when it may (text on the page is selected).
    setTheme(theme, later) {
      this.theme = theme || {};
      this.palette = buildPalette(this.theme);
      if (!later) this.reset();
    }

    reset() {
      if (this.marker) { try { this.marker.dispose(); } catch (_) {} }
      this.marker = null;
      this.frozenRows = 0;
      this.frozen = [];
      this.historyEl.textContent = '';
      this.lastLive = null;
    }

    dispose() {
      this.reset();
      this.liveEl.textContent = '';
    }

    // Reconcile the DOM with the buffer. Cheap when nothing scrolled into
    // history: only the screen region is rebuilt, and only if it changed.
    render() {
      const term = this.term;
      const nb = term.buffer.normal;
      const inAlt = term.buffer.active !== nb;

      // 1. Account for rows trimmed off the top since last time.
      if (this.frozenRows > 0) {
        const m = this.marker;
        if (!m || m.isDisposed || m.line < 0 || m.line > this.frozenRows || m.line > nb.length) {
          this.reset();
        } else if (m.line < this.frozenRows) {
          let trimmed = this.frozenRows - m.line;
          // Drop whole logical lines covering the trimmed rows. A partly
          // trimmed line goes too: its tail is about to follow it.
          while (trimmed > 0 && this.frozen.length) {
            const f = this.frozen.shift();
            f.el.remove();
            trimmed -= f.rows;
          }
          this.frozenRows = m.line;
        }
      }

      // 2. Freeze history that has scrolled above the screen. Not while the
      //    alt buffer is active: the normal buffer can't change then, and
      //    markers are registered against the active buffer.
      let appended = false;
      if (!inAlt) {
        let target = nb.baseY;
        while (target > this.frozenRows && continues(nb, target)) target--;
        if (target > this.frozenRows) {
          const frag = this.doc.createDocumentFragment();
          const lines = [...logicalLines(nb, this.frozenRows, target)];
          const spans = screenSpans(term, nb, lines);
          for (const [k, [a, b]] of lines.entries()) {
            const el = lineEl(this.doc, rowsToHtml(nb, a, b, this.palette, this.theme, spans[k]));
            frag.appendChild(el);
            this.frozen.push({ el, rows: b - a });
          }
          this.historyEl.appendChild(frag);
          if (this.marker) { try { this.marker.dispose(); } catch (_) {} }
          this.marker = term.registerMarker(target - (nb.baseY + nb.cursorY));
          this.frozenRows = target;
          appended = true;
        }
      }

      // 3. Live region: the rest of the normal buffer, or the alt screen.
      const buf = term.buffer.active;
      const start = inAlt ? 0 : this.frozenRows;
      let end = buf.baseY + term.rows;
      const cursorRow = buf.baseY + buf.cursorY;
      // Drop blank rows below the cursor (a fresh shell has a prompt at the
      // top and a screenful of nothing under it).
      while (end - 1 > cursorRow && end - 1 >= start) {
        const l = buf.getLine(end - 1);
        if (l && l.translateToString(true) !== '') break;
        end--;
      }
      let lines = logicalLines(buf, start, end);
      let status = '';
      if (this.hideInputBox) {
        const texts = lines.map(([a, b]) => {
          let t = '';
          for (let y = a; y < b; y++) { const l = buf.getLine(y); if (l) t += l.translateToString(y === b - 1); }
          return t;
        });
        let box = this.findBox ? this.findBox(buf, lines) : undefined;
        if (box === undefined && !inAlt) box = findInputBox(texts, (i) => promptIsEmpty(buf, lines[i][0], lines[i][1]));
        if (box) {
          lines = lines.slice(0, box.start);
          // Drop the blank spacer lines the app leaves above its box.
          while (lines.length) {
            const [a, b] = lines[lines.length - 1];
            if (b - a !== 1 || (buf.getLine(a) && buf.getLine(a).translateToString(true) !== '')) break;
            lines.pop();
          }
          status = box.status;
        }
      }
      if (status !== this.status) {
        this.status = status;
        if (this.onStatus) this.onStatus(status);
      }
      let html = '';
      const spans = screenSpans(term, buf, lines);
      lines.forEach(([a, b], i) => {
        html += `<div class="chat-line">${rowsToHtml(buf, a, b, this.palette, this.theme, spans[i]) || '​'}</div>`;
      });
      const key = (inAlt ? 'A' : 'N') + html;
      if (key !== this.lastLive) {
        this.liveEl.innerHTML = html;
        this.liveEl.classList.toggle('chat-live-alt', inAlt);
        this.lastLive = key;
        return true;
      }
      return appended;
    }
  }

  return { ChatRenderer, buildPalette, rowsToHtml, logicalLines, continues, bufferText, escapeHtml, findInputBox, findPaths, findLonger, linkTarget, looksLikePath, LINK_EXT, linkText, rowsCells, screenSpans, screenLink, findUrls, findLinks, linkSpans, crossLonger, treePaths, TREE_RE, rowsText, joinWrapped, trimAlternate,
    composerEdit, plainPunct, cursorOffset, readShellInput, readClaudeInput, parseSuggestMenu, filterCommands,
    needsPaste, findShellLine, learnPrompt, lineTail, isWinPrompt, isReplPrompt, genericPrompt, samePrompt, isPrompt, maybePrompt, promptPart, asksPassword, composerTarget, draftFits, targetText, setKnownPrompt, boxLeftOver };
});
