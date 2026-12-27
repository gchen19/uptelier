// Agent adapters, client side (#144): how each TUI agent draws its input box,
// its suggestion menus and its status lines, so the chat view's linked
// composer, suggestion strip and status work for any agent -- not just Claude.
//
// An adapter:
//   id, label            'gemini', 'Gemini'
//   transcript           true when the server may serve its conversation
//   readInput(buf, rows) -> { text, below, above, menu, top, bottom } | null
//                        the input box on screen: its text ('' when it holds
//                        only a placeholder), the rows around it, and the
//                        suggestion menu drawn next to it ({ items: [{ label,
//                        desc, name? }], selected } | null). top/bottom: the
//                        box's buffer rows.
//   matches(buf, rows, lines) -> true when this agent is on screen
//   findWorking(lines)   the "working" line, or ''
//   findMode(lines)      the mode ("plan mode", "accepting edits"), or ''
//   findPrompt(lines)    a numbered choice waiting for an answer (permission,
//                        trust, pickers): { question, options } | null
//   endKey               the key that scrolls its conversation to the end, where
//                        it scrolls by itself. Only one seen to work, and to do
//                        nothing else (a draft, a menu)
//   boxStatus(below)     text for the composer placeholder when the empty box
//                        is hidden ('' = none)
// Claude keeps its own readers (chat-view.js readClaudeInput, claude-chat.js),
// so its behaviour is unchanged. A generic adapter reads any box-drawn input
// line with a prompt glyph and any marked menu, for agents with no adapter.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthAgents = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  const isNode = typeof module === 'object' && module.exports;
  const chatApi = () => (root && root.HearthChat) || (isNode ? require('./chat-view.js') : null);
  const claudeApi = () => (root && root.HearthClaude) || (isNode ? require('./claude-chat.js') : null);

  // ---- screen primitives ---------------------------------------------------

  // Box edges: [top, bottom] patterns per kind.
  const EDGES = {
    rule: [/^\s*[─━]{12,}\s*$/, /^\s*[─━]{12,}\s*$/],
    round: [/^\s*╭─{10,}╮\s*$/, /^\s*╰─{10,}╯\s*$/],
    square: [/^\s*┌─{10,}┐\s*$/, /^\s*└─{10,}┘\s*$/],
    half: [/^\s*▀{12,}\s*$/, /^\s*▄{12,}\s*$/], // Gemini CLI to 0.3x: a tinted panel
    panel: [/^\s*▄{12,}\s*$/, /^\s*▀{12,}\s*$/], // and since: the same, drawn from outside
    labelled: [/^\s*─{12,}\s*$/, /^\s*─+ \S.*\S ─+\s*$/], // Qwen Code: the mode is written in the lower rule
  };
  const SCROLL_GLYPHS = /^[\s▋▌▍▎▏█▐│┃]*/;

  function rowText(buf, y) {
    const l = buf.getLine(y);
    return l ? l.translateToString(true) : '';
  }

  // Cells of a row: [{ ch, x, ghost, inverse, fg }], wide-glyph tails skipped.
  // ghost: drawn as a hint, not typed text -- dim, or grey. Placeholders and
  // inline completions are grey in every agent seen; typed text is in the
  // default colour, except what an agent highlights as you type (Gemini
  // colours a /command or @path in its accent colour), which is saturated.
  function greyish(cell) {
    if (cell.isFgDefault()) return false;
    const v = cell.getFgColor();
    if (cell.isFgRGB()) {
      const r = (v >> 16) & 255, g = (v >> 8) & 255, b = v & 255;
      return Math.max(r, g, b) - Math.min(r, g, b) <= 40;
    }
    return v === 8 || v === 7 || (v >= 232 && v <= 255); // palette: bright black, white (Copilot greys its hints in it), the grey ramp
  }
  function rowCells(buf, y) {
    const line = buf.getLine(y);
    const cell = buf.getNullCell();
    const out = [];
    if (!line) return out;
    for (let x = 0; x < line.length; x++) {
      if (!line.getCell(x, cell)) continue;
      if (cell.getWidth() === 0) continue;
      const ch = cell.getChars() || ' ';
      out.push({
        ch, x,
        inverse: !!cell.isInverse(),
        ghost: !!cell.isDim() || greyish(cell),
        fg: cell.isFgDefault() ? 'd' : (cell.isFgRGB() ? 'r' : 'p') + cell.getFgColor(),
        bg: cell.isBgDefault() ? 'd' : (cell.isBgRGB() ? 'r' : 'p') + cell.getBgColor(),
        bold: !!cell.isBold(),
      });
    }
    return out;
  }

  // The bottom-most input box of the given edge kinds whose first inner row
  // starts with a prompt glyph. -> { top, bottom (its outer rows), first,
  // last (the text rows), kind } (buffer rows) | null
  function findBox(buf, rows, kinds, promptRe) {
    const base = buf.baseY;
    const lo = Math.max(base, base + rows - 40);
    for (let b = base + rows - 1; b > lo; b--) {
      const tb = rowText(buf, b);
      for (const k of kinds) {
        if (!EDGES[k] || !EDGES[k][1].test(tb)) continue;
        for (let t = b - 2; t >= Math.max(lo, b - 20); t--) {
          const tt = rowText(buf, t);
          if (EDGES[k][0].test(tt) && promptRe.test(rowText(buf, t + 1))) return { top: t, bottom: b, first: t + 1, last: b - 1, kind: k };
          if (EDGES[k][1].test(tt)) break; // another box's bottom: not ours
        }
      }
      if (kinds.includes('line') && promptRe.test(tb)) {
        // A bare prompt row (aider-style "> "): only the one the cursor is
        // on -- an earlier "> /cmd" echoed above the output is history.
        if (buf.cursorY + base === b) return { top: b, bottom: b, first: b, last: b, kind: 'line' };
      }
      if (kinds.includes('bg') && promptRe.test(tb)) {
        // Codex: no border, a block in a tinted background.
        const cells = rowCells(buf, b);
        const g = cells.find((c) => c.ch.trim());
        if (g && g.bg !== 'd') {
          let t = b; while (t - 1 >= lo && rowCells(buf, t - 1).some((c) => c.bg === g.bg)) t--;
          let e = b; while (e + 1 < base + rows && rowCells(buf, e + 1).some((c) => c.bg === g.bg)) e++;
          return { top: t, bottom: e, first: b, last: e, kind: 'bg' };
        }
      }
    }
    return null;
  }

  // The text typed in the box rows (first row starts with the prompt glyph).
  // The caret is the terminal cursor when it sits in the box, else the first
  // inverse cell (TUIs that hide the cursor draw their own). Before the caret
  // everything counts; from the caret on, text stops at the first ghost cell
  // (placeholder, inline completion). Rows the app wrapped are re-joined.
  function readBoxText(buf, first, last, glyphRe) {
    const rowsCells = [];
    for (let y = first; y <= last; y++) {
      const cells = rowCells(buf, y);
      // Borders: a leading / trailing │ (and the padding before it).
      let a = 0; let z = cells.length;
      while (a < z && cells[a].ch === ' ' && !cells[a].inverse) a++;
      if (a < z && /[│┃]/.test(cells[a].ch)) a++;
      else a = 0;
      if (y !== first && cells.slice(a).map((c) => c.ch).join('').trimStart().startsWith(':::')) { // Crush
        a = cells.findIndex((c) => c.ch === ':') + 3;
      }
      while (z > a && cells[z - 1].ch === ' ' && !cells[z - 1].inverse) z--;
      let edge = cells.length; // where text must stop: the right border or the screen edge
      if (z > a && /[│┃]/.test(cells[z - 1].ch)) { z--; edge = z; }
      if (y === first && !glyphRe) { // nothing marks the text: it starts behind the bar
        for (let ind = 0; ind < 2 && a < z && cells[a].ch === ' ' && !cells[a].inverse; ind++) a++;
      } else if (y === first) {
        const gi = cells.findIndex((c, i) => i >= a && glyphRe.test(c.ch));
        if (gi < 0) return null;
        a = gi + 1;
        if (a < z && cells[a].ch === ' ' && !cells[a].inverse) a++;
      } else {
        // Continuation rows are indented under the text.
        let ind = 0;
        while (a < z && cells[a].ch === ' ' && !cells[a].inverse && ind < 4) { a++; ind++; }
      }
      rowsCells.push({ y, cells: cells.slice(a, z), width: edge - a });
    }
    const cy = buf.baseY + buf.cursorY;
    let caret = null;
    for (const r of rowsCells) {
      if (r.y === cy) {
        const i = r.cells.findIndex((c) => c.x >= buf.cursorX);
        caret = { y: r.y, i: i < 0 ? r.cells.length : i };
      }
    }
    if (!caret) {
      for (const r of rowsCells) {
        const i = r.cells.findIndex((c) => c.inverse);
        if (i >= 0) { caret = { y: r.y, i }; break; }
      }
    }
    let after = !caret; // no caret at all: judge every cell as after it
    let stopped = false;
    const parts = [];
    for (const r of rowsCells) {
      let s = '';
      for (let i = 0; i < r.cells.length && !stopped; i++) {
        const c = r.cells[i];
        if (caret && r.y === caret.y && i === caret.i) {
          after = true;
          // The caret cell holds the next typed char, or the first char of a
          // completion: decide by the cell after it.
          const next = r.cells.slice(i + 1).find((n) => n.ch.trim());
          if (!c.ch.trim() || !next || next.ghost) { if (next && next.ghost) stopped = true; continue; }
          s += c.ch;
          continue;
        }
        if (after && c.ch.trim() && c.ghost) { stopped = true; break; }
        s += c.ch;
      }
      parts.push({ s: s.replace(/\s+$/, ''), wrapped: false, r });
      if (stopped) break;
    }
    // A row the app filled to its edge (or word-wrapped) continues the line.
    let text = '';
    parts.forEach((p, k) => {
      if (k === 0) { text = p.s; return; }
      if (!p.s) return;
      const prev = parts[k - 1];
      const fullRow = prev.s.length >= prev.r.width;
      text += fullRow ? p.s : ' ' + p.s;
    });
    // A caret-less box whose every cell is a ghost is empty.
    return text.replace(/\s+$/, '');
  }

  // A menu drawn as rows of the same shape, the selected one in its own
  // colour (Gemini's / and @ menus, Copilot's): no marker glyph. rowsY: the
  // candidate rows (buffer rows), top to bottom; the block ends at a blank
  // row, a scroll marker ("▼", "(1/34)"), or a row of another layout.
  // -> { items: [{ label, desc }], selected } | null
  // footer: rows of the agent's own footer, which end the block (at phone
  // width a wrapped footer can look like a menu with one highlighted row).
  function parseColorMenu(buf, rowsY, footer) {
    const rows = [];
    let descCol = null;
    for (const y of rowsY) {
      const t = rowText(buf, y).replace(/\s*[┃│█▌]\s*$/, '');
      if (!t.trim() || /^\s*[▼▲↓↑]\s*$/.test(t) || /^\s*\(\d+\/\d+\)\s*$/.test(t)) break;
      if (footer && footer.test(t)) break;
      const lead = SCROLL_GLYPHS.exec(t)[0].length;
      const body = t.slice(lead);
      let split = /^(\S+(?: \S+)*?)\s{2,}(\S.*)$/.exec(body);
      // A label as long as its column leaves one space before the
      // description ("/share [file|gist] [path] Share session…"): split it
      // at the column the other rows use.
      if (descCol > lead && t[descCol - 1] === ' ' && t[descCol] && t[descCol] !== ' '
          && (!split || lead + body.indexOf(split[2], split[1].length) !== descCol)) {
        split = [null, t.slice(lead, descCol).trim(), t.slice(descCol)];
      }
      const dc = split ? lead + body.indexOf(split[2], split[1].length) : -1;
      if (descCol === null) descCol = dc;
      else if (dc !== descCol) break;
      const cells = rowCells(buf, y);
      const c = cells.find((x) => x.x >= lead && x.ch.trim());
      if (!c) break;
      rows.push({ label: split ? split[1] : body.trim(), desc: split ? split[2].trim() : '', style: c.fg + (c.bold ? 'b' : '') + c.bg + (c.inverse ? 'i' : ''), lit: c.bg !== 'd' || c.inverse });
    }
    // At phone width an agent's footer can follow the menu with no blank
    // row (Gemini's ".../project" line): when the whole block has no single
    // highlighted row, drop rows from the end until it has.
    // (A trimmed block keeps two rows at least: one coloured row alone is
    // just as likely a footer hint.)
    for (let n = rows.length; n >= Math.min(2, rows.length); n--) {
      const sel = colorSelected(rows.slice(0, n));
      if (sel >= 0) return { items: rows.slice(0, n).map(({ label, desc }) => ({ label, desc })), selected: sel };
    }
    return null;
  }
  // The one row in its own style among rows of one other style, or -1.
  function colorSelected(rows) {
    if (rows.length === 1) return rows[0].style === 'dd' ? -1 : 0;
    const count = new Map();
    for (const r of rows) count.set(r.style, (count.get(r.style) || 0) + 1);
    if (rows.length === 2 && count.size === 2 && rows[0].lit !== rows[1].lit) return rows[0].lit ? 0 : 1; // of two, the one on a background
    const uniq = rows.map((r, i) => (count.get(r.style) === 1 ? i : -1)).filter((i) => i >= 0);
    return uniq.length === 1 && count.size === 2 ? uniq[0] : -1;
  }

  function slashName(label) {
    const m = /^\/([\w:.-]+)(?:$|[\s,])/.exec(label || '');
    return m ? m[1] : null;
  }

  // Generic input reader for a box shape. cfg: { kinds, glyphs (RegExp
  // char class source), menuBelow, menuAbove, colorMenus }
  // Around the cursor: every one of these programs keeps it in its input box.
  // For an agent known to run here whose box has none of the shapes above (they
  // change with every other version): the rows between two drawn edges, or
  // behind a bar with an edge at one end. Never for a screen nobody vouches
  // for: a shell's cursor sits under some line, too.
  const EDGE_START = /^[╭╰┌└├╹╻┏┗]?[─━═▀▄▔▁]{3,}/;
  const EDGE_END = /[─━═▀▄▔▁][╮╯┐┘┤┛┓]?$/;
  function isEdge(row) {
    const s = row.trim();
    return s.length >= 12 && EDGE_START.test(s) && EDGE_END.test(s) && !/█/.test(s);
  }
  const BAR = /^\s*[┃▌▎▍](?=\s|$)/;
  const isBar = (row) => BAR.test(row) && !/\S.*[┃│]\s*$/.test(row); // (closed on the right: a list)
  const inBar = (row) => row.replace(BAR, '').trim();
  function findNear(buf, rows, promptRe) {
    const base = buf.baseY, end = base + rows, cy = base + buf.cursorY;
    if (isBar(rowText(buf, cy))) return barAt(buf, rows, cy);
    let t = cy - 1; while (t >= base && cy - t <= 12 && !isEdge(rowText(buf, t))) t--;
    let b = cy + 1; while (b < end && b - cy <= 12 && !isEdge(rowText(buf, b))) b++;
    if (t < base || b >= end || !isEdge(rowText(buf, t)) || !isEdge(rowText(buf, b))) return null;
    return promptRe.test(rowText(buf, t + 1)) ? { top: t, bottom: b, first: t + 1, last: b - 1, kind: 'near' } : null;
  }
  // A box that is a thick bar down its left side (Copilot, OpenCode); y: one of
  // its rows. statusRow: its last paragraph is the agent's (OpenCode: the model).
  function barAt(buf, rows, y, { statusRow = false } = {}) {
    const base = buf.baseY, end = base + rows;
    let t = y; while (t - 1 >= base && isBar(rowText(buf, t - 1))) t--;
    let b = y; while (b + 1 < end && isBar(rowText(buf, b + 1))) b++;
    const over = t - 1 >= base && isEdge(rowText(buf, t - 1));
    const under = b + 1 < end && isEdge(rowText(buf, b + 1));
    if (!over && !under) return null;
    const box = { top: over ? t - 1 : t, bottom: under ? b + 1 : b, kind: over ? 'bars' : 'bar' };
    const full = (r) => !!inBar(rowText(buf, r));
    let last = b; while (last > t && !full(last)) last--;
    let status = '';
    if (statusRow) {
      let s = last; while (s > t && full(s - 1)) s--;
      if (s > t) { status = inBar(rowText(buf, s)); last = s - 1; while (last > t && !full(last)) last--; }
    }
    let first = t; while (first < last && !full(first)) first++;
    const cy = base + buf.cursorY;
    if (first === last && !full(first) && cy >= t && cy <= b) first = last = cy;
    return { ...box, first, last, status };
  }
  // The lowest box of that shape on the screen.
  function findBar(buf, rows, opts) {
    for (let y = buf.baseY + rows - 1; y > buf.baseY; y--) {
      if (/^\s*╹▀{10,}/.test(rowText(buf, y)) && isBar(rowText(buf, y - 1))) return barAt(buf, rows, y - 1, opts);
    }
    return null;
  }
  // Crush: " > text", then "::: " rows down to the box's height.
  function findColons(buf, rows) {
    const base = buf.baseY;
    for (let b = base + rows - 1; b > base; b--) {
      if (!/^\s*:::(\s|$)/.test(rowText(buf, b))) continue;
      if (/^\s*│.*│/.test(rowText(buf, base + buf.cursorY))) return null; // a palette over it has the keys
      let t = b; while (t > base && /^\s*:::(\s|$)/.test(rowText(buf, t))) t--;
      return /^\s*[>!](\s|$)/.test(rowText(buf, t)) ? { top: t, bottom: b, first: t, last: b, kind: 'colons' } : null;
    }
    return null;
  }
  // Rows of a menu without the frame around it.
  const unframe = (l) => l.replace(/^\s*[┃│▌]\s?/, ' ').replace(/\s*[┃│▌█]\s*$/, '');

  function makeReader(cfg) {
    const glyphRe = new RegExp(`^[${cfg.glyphs}]$`);
    const promptRe = new RegExp(`^\\s*[│┃]?\\s*[${cfg.glyphs}](\\s|$)`);
    // near: this agent is known to run here (detect, by its hint).
    return function readInput(buf, rows, near = true) {
      const box = (cfg.kinds.length && findBox(buf, rows, cfg.kinds, promptRe))
        || (cfg.bar && findBar(buf, rows, cfg.bar === true ? undefined : cfg.bar))
        || (cfg.colons && findColons(buf, rows))
        || (near ? findNear(buf, rows, promptRe) : null);
      // (chat-view.js: a box its agent left behind is nobody's input.)
      if (!box || chatApi().boxLeftOver(buf, box.bottom)) return null;
      const text = readBoxText(buf, box.first, box.last, box.kind === 'bar' || box.kind === 'bars' ? null : glyphRe);
      if (text === null) return null;
      // "› 1. Yes" between two edges is a question, not a draft.
      if (/^\d{1,2}[.)]\s/.test(text) && claudeApi() && claudeApi().parseMenu(screenLines(buf, rows))) return null;
      const base = buf.baseY;
      const below = [];
      const belowY = [];
      for (let y = box.bottom + 1; y < base + rows; y++) { below.push(rowText(buf, y)); belowY.push(y); }
      while (below.length && !below[below.length - 1].trim()) { below.pop(); belowY.pop(); }
      const above = [];
      const aboveY = [];
      let up = box.top - 1;
      if (cfg.menuGap && up > base && !rowText(buf, up).trim()) up--;
      for (let y = up; y >= base && rowText(buf, y).trim(); y--) { above.unshift(rowText(buf, y)); aboveY.unshift(y); }
      const C = chatApi();
      let menu = null;
      let menuTop = null; // where a menu above the box starts
      // An open dialog has the keys; what stands above it was sent already.
      const cy = base + buf.cursorY;
      if ((cy < box.top || cy > box.bottom) && below.length > 3 && claudeApi() && claudeApi().parseMenu(below, { markers: '❯›>●' })) return null;
      if (text) {
        // Above a command being typed: its menu, not the message over that.
        if (/^\//.test(text)) while (above.length && !/^[\s\u276F\u203A>┃│▌]*\//.test(above[0]) && above.some((l) => /^[\s\u276F\u203A>┃│▌]*\/\w/.test(l))) { above.shift(); aboveY.shift(); }
        if (cfg.menuAbove !== false) menu = C.parseSuggestMenu(above.map(unframe));
        if (menu) menuTop = aboveY[0];
        if (!menu && cfg.menuBelow !== false) menu = C.parseSuggestMenu(below);
        if (!menu && cfg.colorMenus && /(?:^|\s)[/@#$]\S*(?: .*)?$/.test(text)) {
          menu = cfg.colorBelow === false ? null : parseColorMenu(buf, belowY, cfg.footer);
          // (Above is the conversation, unless a command or a file is being picked.)
          if (!menu && (cfg.menuAbove !== false || /^[/@]/.test(text))) {
            menu = parseColorMenu(buf, aboveY, cfg.footer);
            if (menu) menuTop = aboveY[0];
          }
        }
      }
      if (menu) {
        // Agents that list commands without their slash (Gemini) still mean them.
        const slash = text.startsWith('/');
        for (const it of menu.items) {
          if (slash && !it.label.startsWith('/') && /^[\w:.-]+$/.test(it.label)) it.label = '/' + it.label;
          const n = slashName(it.label);
          if (n) it.name = n;
        }
      }
      return { text, below, above, menu, menuTop, top: box.top, bottom: box.bottom, kind: box.kind, status: box.status || '' };
    };
  }

  const BOX = /^[\s│┃|]+|[\s│┃|]+$/g;

  // The last n lines that say something, top to bottom.
  const tail = (lines, n) => lines.filter((l) => l.trim()).slice(-n);

  // "Working" line: the spinner line carrying an interrupt hint.
  function genericWorking(lines) {
    for (let y = lines.length - 1; y >= Math.max(0, lines.length - 30); y--) {
      const l = lines[y];
      // (The keys of a dialog, wrapped on a narrow screen: "Enter to submit · Tab to" / "edit answers · Esc to cancel".)
      if (/\b(esc|ctrl\+c)\b[^·]{0,12}\bto (interrupt|cancel)\b|\((esc|ctrl\+c) to (interrupt|cancel)/i.test(l)
          && !/to navigate|enter to (select|confirm|submit)/i.test(`${y ? lines[y - 1].replace(BOX, '') : ''} ${l}`)) {
        return l.replace(BOX, '').trim();
      }
    }
    return '';
  }

  function promptFinder(markers) {
    return (lines) => {
      const H = claudeApi();
      return H ? H.parseMenu(lines, markers ? { markers } : undefined) : null;
    };
  }

  // ---- adapters -----------------------------------------------------------

  const claude = {
    id: 'claude', label: 'Claude', transcript: true,
    endKey: '\x1b[1;5F', // Ctrl+End
    readInput(buf, rows) {
      const r = chatApi().readClaudeInput(buf, rows);
      if (r && r.menu) for (const it of r.menu.items) { const n = slashName(it.label); if (n) it.name = n; }
      return r;
    },
    matches(buf, rows) { return !!chatApi().readClaudeInput(buf, rows); },
    findWorking: (lines) => claudeApi().findWorking(lines),
    findMode: (lines) => claudeApi().findMode(lines),
    findPrompt: promptFinder(null),
    boxStatus: null, // the renderer's own Claude box handling
  };

  // Gemini CLI (0.31, Ink): a tinted panel drawn with half blocks,
  //   ▀▀▀▀▀▀
  //    > Type your message or @path/to/file      (grey placeholder)
  //   ▄▄▄▄▄▄
  // the / and @ menus below it, the selected row in the accent colour (no
  // glyph), "▼" and "(1/34)" when it scrolls; then the footer (cwd, sandbox,
  // model). Trust / auth / tool-approval choices: "● 1. ..." numbered rows.
  // Working: "⠋ Thinking... (esc to cancel, 5s)". Normal screen buffer.
  const gemini = {
    id: 'gemini', label: 'Gemini', transcript: true,
    readInput: makeReader({ kinds: ['half', 'panel', 'round'], glyphs: '>!*', colorMenus: true, menuAbove: false }),
    matches(buf, rows) { return !!gemini.readInput(buf, rows, false); },
    findWorking: genericWorking,
    findMode(lines) {
      for (let y = lines.length - 1; y >= Math.max(0, lines.length - 12); y--) {
        const m = /(accepting edits|YOLO mode|plan mode)[^(]*\((?:shift ?\+ ?tab|ctrl ?\+ ?y) to (?:toggle|cycle)\)/i.exec(lines[y]);
        if (m) return m[1];
      }
      return '';
    },
    findPrompt: promptFinder('❯›>●'),
    boxStatus: () => '',
  };

  // GitHub Copilot CLI (0.0.42x): Claude-like rules around a "❯ " line, but
  // the placeholder ("Type @ to mention files, # for issues/PRs, ...") and
  // inline completions are grey, not dim, and the cursor is drawn as an
  // inverse cell. Menus below: "/name args   desc…" rows or "▋  @file" rows
  // (▋ is a scrollbar), the selected one cyan. Footer: "shift+tab switch
  // mode", "Remaining reqs.: N%". Working: "◉ Thinking (Esc to cancel)".
  // Since 1.0: full screen, the box a bar with "╻▄▄" over and "╹▀▀" under it and
  // no glyph, the menus above it, footer "Interactive · Manual Approval · …".
  const COPILOT_SIG = /shift\+tab switch mode|Remaining reqs\.|Type @ to mention files|ctrl\+s run command|ctrl\+q enqueue/;
  const copilot = {
    id: 'copilot', label: 'Copilot', transcript: true,
    readInput: makeReader({ kinds: ['rule'], bar: true, menuGap: true, glyphs: '❯>', colorMenus: true, footer: /shift\+tab|ctrl\+[a-z] |Remaining reqs\.|^\s*mode\s+command\s*$/ }),
    matches(buf, rows, lines) {
      const r = copilot.readInput(buf, rows, false);
      return !!r && (r.kind === 'bars' || (r.kind === 'rule' && (lines || screenLines(buf, rows)).some((l) => COPILOT_SIG.test(l))));
    },
    findWorking: genericWorking,
    findMode(lines) {
      for (let y = lines.length - 1; y >= Math.max(0, lines.length - 6); y--) {
        const now = /^\s*(Interactive|Plan|Autopilot) · ([^·]+?) · /.exec(lines[y]);
        if (now) return `${now[1]} · ${now[2]}`;
        const m = /\b(plan mode|autopilot|allow-all|yolo)\b/i.exec(lines[y]);
        if (m && !/switch mode/i.test(lines[y])) return m[1];
      }
      return '';
    },
    findPrompt: promptFinder(null),
    boxStatus: () => '',
  };

  // OpenAI Codex CLI (from the codex-rs source; not verified live): no
  // border, "› " (bold) in a block with a tinted background, dim placeholder
  // ("Ask Codex to do anything"); grey top/bottom rules instead when the
  // terminal background is unknown. Popups render above the composer, the
  // selected row "› " and bold. Footer "? for shortcuts", "N% context left".
  // Working: "• Working (0s • esc to interrupt)". Alternate screen by default.
  const codex = {
    id: 'codex', label: 'Codex', transcript: true,
    readInput: makeReader({ kinds: ['bg', 'rule'], glyphs: '›!', colorMenus: false }),
    matches(buf, rows, lines) {
      const r = codex.readInput(buf, rows, false);
      if (!r) return false;
      const cy = buf.baseY + buf.cursorY; // (what was sent stays above, tinted the same)
      return (r.kind === 'bg' && cy >= r.top && cy <= r.bottom) || (lines || screenLines(buf, rows)).some((l) => /context left|Ask Codex to do anything/.test(l));
    },
    findWorking: genericWorking,
    findMode: () => '',
    findPrompt: promptFinder(null),
    boxStatus: () => '',
  };

  // OpenCode (1.19): full screen, a bar "┃" with "╹▀▀" under it: the text, a
  // blank row, "Build · <model>". Menus above it, framed, selection by colour.
  const opencode = {
    id: 'opencode', label: 'OpenCode', transcript: false,
    readInput: makeReader({ kinds: [], bar: { statusRow: true }, glyphs: '>', colorMenus: true, colorBelow: false }),
    matches(buf, rows) { const r = opencode.readInput(buf, rows, false); return !!r && r.kind === 'bar' && !!r.status; },
    findWorking(lines) { return genericWorking(lines) || (tail(lines, 8).some((l) => /\besc\b.{0,12}\binterrupt\b/i.test(l)) ? 'Working…' : ''); },
    findMode(lines) { for (const l of tail(lines, 20).reverse()) { const m = /^\s*┃\s+([A-Z]\w+) · \S/.exec(l); if (m) return m[1]; } return ''; },
    findPrompt: promptFinder(null),
    boxStatus: () => '',
  };

  // Qwen Code (0.31, from Gemini CLI): full screen, a rule over the box and one
  // under it with the mode written in it, "> " and grey placeholder, the
  // command menu below, its selected row marked ">".
  const qwen = {
    id: 'qwen', label: 'Qwen', transcript: false,
    readInput: makeReader({ kinds: ['labelled', 'rule'], glyphs: '>!*?', colorMenus: true, menuAbove: false }),
    matches(buf, rows, lines) {
      const r = qwen.readInput(buf, rows, false);
      return !!r && (lines || screenLines(buf, rows)).some((l) => /shift \+ tab to cycle|Qwen Code \(v/.test(l));
    },
    findWorking: genericWorking,
    findMode(lines) { for (const l of tail(lines, 14).reverse()) { const m = /^\s*─{3,} (.+?) \(shift ?\+ ?tab/.exec(l); if (m) return m[1]; } return ''; },
    findPrompt: promptFinder('❯›>●'),
    boxStatus: () => '',
  };

  // Crush (1.1): full screen, no border: "> text" over rows of ":::".
  const crush = {
    id: 'crush', label: 'Crush', transcript: false,
    readInput: makeReader({ kinds: [], colons: true, glyphs: '>!', colorMenus: false }),
    matches(buf, rows) { return !!crush.readInput(buf, rows, false); },
    findWorking(lines) { return genericWorking(lines) || (tail(lines, 3).some((l) => /\besc cancel\b/.test(l)) ? 'Working…' : ''); },
    findMode: () => '',
    findPrompt: promptFinder(null),
    boxStatus: () => '',
  };

  // Anything else with a box-drawn input line and a prompt glyph (Grok Build,
  // other ratatui/Ink TUIs). Glyph-marked menus only.
  const generic = {
    id: 'generic', label: 'Agent', transcript: false,
    readInput: makeReader({ kinds: ['rule', 'round', 'square', 'half'], glyphs: '>❯›', colorMenus: true }),
    matches(buf, rows) { return !!generic.readInput(buf, rows, false); },
    findWorking: genericWorking,
    findMode: () => '',
    findPrompt: promptFinder('❯›>●'),
    boxStatus: () => '',
  };

  // Most specific first: Copilot's box would also read as Claude's.
  const BUILTIN = [copilot, opencode, qwen, crush, gemini, codex, claude, generic];
  const ADAPTERS = BUILTIN.slice();
  const byId = (id) => ADAPTERS.find((a) => a.id === id) || null;

  // Custom agents (server lib/agents/custom.js, from ~/.hearthbay/agents.json):
  // { id, label, prompt, box, screen, working, mode, footer } -> an adapter.
  // Without a `screen` pattern one is only picked when the server names it
  // (launch record or process list): a bare prompt row looks like too many
  // other things to claim from the screen alone.
  const reOf = (r) => { if (!r) return null; try { return new RegExp(r.source, r.flags || ''); } catch (_) { return null; } };
  function customAdapter(spec) {
    const glyphs = String(spec.prompt || '❯›>').replace(/[\]^-]/g, '\\$&');
    const screen = reOf(spec.screen), working = reOf(spec.working), mode = reOf(spec.mode);
    const a = {
      id: spec.id, label: spec.label || spec.id, transcript: false, custom: true,
      readInput: makeReader({ kinds: spec.box || ['rule', 'round', 'square', 'half'], glyphs, colorMenus: true, footer: reOf(spec.footer) || undefined }),
      matches(buf, rows, lines) {
        return !!screen && (lines || screenLines(buf, rows)).some((l) => screen.test(l)) && !!a.readInput(buf, rows, false);
      },
      findWorking(lines) {
        if (!working) return genericWorking(lines);
        for (let y = lines.length - 1; y >= Math.max(0, lines.length - 30); y--) if (working.test(lines[y])) return lines[y].replace(BOX, '').trim();
        return '';
      },
      findMode(lines) {
        if (!mode) return '';
        for (let y = lines.length - 1; y >= Math.max(0, lines.length - 12); y--) { const m = mode.exec(lines[y]); if (m) return (m[1] || m[0]).trim(); }
        return '';
      },
      findPrompt: promptFinder('❯›>●'),
      boxStatus: () => '',
      // The keys that pick option n of a card.
      answerKeys: spec.choice === 'enter' ? (n) => `${n}\r` : null,
    };
    return a;
  }
  // Replace the custom set (called with the server's list on start-up).
  function configure(specs) {
    ADAPTERS.length = 0;
    const extra = [];
    for (const s of Array.isArray(specs) ? specs : []) {
      if (!s || typeof s.id !== 'string' || BUILTIN.some((b) => b.id === s.id)) continue;
      try { extra.push(customAdapter(s)); } catch (_) { /* skip a bad spec */ }
    }
    // Custom before the built-ins: one with a screen pattern is more specific
    // than the generic box reader, and never claims another agent's screen
    // without its own text on it.
    ADAPTERS.push(...extra, ...BUILTIN);
    return extra.map((a) => a.id);
  }
  if (root && Array.isArray(root.HEARTHBAY_AGENTS)) configure(root.HEARTHBAY_AGENTS);

  function screenLines(buf, rows) {
    const out = [];
    for (let y = buf.baseY; y < buf.baseY + rows; y++) out.push(rowText(buf, y));
    return out;
  }

  // Adapters whose screen signature is present, most specific first.
  function fits(buf, rows) {
    const lines = screenLines(buf, rows);
    return ADAPTERS.filter((a) => a.matches(buf, rows, lines));
  }

  // The adapter for a window. hint: the agent the server knows runs there
  // (launch record or process tree); sticky: the one picked last time. A
  // hint wins over the screen (Copilot's menu covers its footer, so the
  // screen alone can't always tell it from Claude); a sticky pick is kept
  // while its box is still on screen.
  function detect(buf, rows, { hint, sticky } = {}) {
    const h = byId(hint);
    if (h) return h;
    const s = byId(sticky);
    // (Or while it asks something: a sample in its theme picker can look like
    // another agent's box.)
    if (s && s !== generic && (s.readInput(buf, rows) || s.findPrompt(screenLines(buf, rows)))) return s;
    const f = fits(buf, rows);
    return f[0] || null;
  }

  return {
    ADAPTERS, byId, detect, fits, configure, customAdapter, findBox, readBoxText, parseColorMenu, makeReader, rowCells, screenLines,
    genericWorking, slashName,
  };
});
